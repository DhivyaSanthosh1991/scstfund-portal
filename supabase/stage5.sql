-- =====================================================================
-- Stage 5: AI BDD analyst, document requests, AI-prepared report
-- Run once in the Supabase SQL editor AFTER stage4.sql. Safe to re-run.
--   * bdd_doc_requests   what the fund team asks each startup to upload at BDD
--   * bdd_ai_digests     what the AI read in each uploaded document (cached)
--   * bdd_ai_runs        every AI run (who, what, when, result) - also in the audit trail
--   * bdd_ai_drafts      the AI-drafted BDD report, editable by the fund team
--   * bdd_reports        gets source ('partner' or 'ai') and prepared_by, so one person
--                        prepares an AI report and a different person confirms it
-- =====================================================================

-- ---------------------------------------------------------------------
-- Document requests (the AI proposes, the fund team approves)
-- ---------------------------------------------------------------------
create table if not exists public.bdd_doc_requests (
  id             uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  title          text not null check (char_length(title) between 2 and 200),
  detail         text check (detail is null or char_length(detail) <= 1500),
  status         text not null default 'proposed' check (status in ('proposed','approved','dropped')),
  source         text not null default 'staff' check (source in ('ai','staff')),
  position       integer not null default 0,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  approved_by    uuid,
  approved_at    timestamptz,
  applicant_note text check (applicant_note is null or char_length(applicant_note) <= 1000),
  note_at        timestamptz
);
create index if not exists bdd_req_app_idx on public.bdd_doc_requests(application_id, position);

alter table public.documents add column if not exists request_id uuid references public.bdd_doc_requests(id) on delete set null;

create table if not exists public.bdd_ai_digests (
  document_id    uuid primary key references public.documents(id) on delete cascade,
  application_id uuid not null references public.applications(id) on delete cascade,
  digest         jsonb not null,
  model          text,
  created_by     uuid,
  created_at     timestamptz not null default now()
);
create index if not exists bdd_dig_app_idx on public.bdd_ai_digests(application_id);

create table if not exists public.bdd_ai_runs (
  id             uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  kind           text not null check (kind in ('digest','brief','requests','notes','report')),
  status         text not null default 'running' check (status in ('running','done','failed')),
  subject_id     uuid,
  requested_by   uuid,
  model          text,
  started_at     timestamptz not null default now(),
  finished_at    timestamptz,
  output         jsonb,
  error          text,
  inputs         jsonb not null default '{}'::jsonb
);
create index if not exists bdd_run_app_idx on public.bdd_ai_runs(application_id, kind, started_at desc);
create index if not exists bdd_run_user_idx on public.bdd_ai_runs(requested_by, started_at desc);

create table if not exists public.bdd_ai_drafts (
  application_id uuid primary key references public.applications(id) on delete cascade,
  report         jsonb not null,
  total          integer not null default 0 check (total between 0 and 100),
  tier           text not null default 'D' check (tier in ('A','B','C','D')),
  run_id         uuid references public.bdd_ai_runs(id) on delete set null,
  generated_at   timestamptz not null default now(),
  edited_by      uuid,
  edited_at      timestamptz
);

alter table public.bdd_reports add column if not exists source text not null default 'partner';
alter table public.bdd_reports add column if not exists prepared_by uuid;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'bdd_reports_source_check') then
    alter table public.bdd_reports add constraint bdd_reports_source_check check (source in ('partner','ai'));
  end if;
end $$;

alter table public.bdd_doc_requests enable row level security;
alter table public.bdd_ai_digests   enable row level security;
alter table public.bdd_ai_runs      enable row level security;
alter table public.bdd_ai_drafts    enable row level security;

drop policy if exists bq_staff_read on public.bdd_doc_requests;
drop policy if exists bq_owner_read on public.bdd_doc_requests;
drop policy if exists bg_staff_read on public.bdd_ai_digests;
drop policy if exists bn_staff_read on public.bdd_ai_runs;
drop policy if exists bf_staff_read on public.bdd_ai_drafts;
create policy bq_staff_read on public.bdd_doc_requests for select to authenticated using (private.is_staff());
create policy bq_owner_read on public.bdd_doc_requests for select to authenticated using (status = 'approved' and private.is_own_app(application_id));
create policy bg_staff_read on public.bdd_ai_digests   for select to authenticated using (private.is_staff());
create policy bn_staff_read on public.bdd_ai_runs      for select to authenticated using (private.is_staff());
create policy bf_staff_read on public.bdd_ai_drafts    for select to authenticated using (private.is_staff());
revoke all on public.bdd_doc_requests, public.bdd_ai_digests, public.bdd_ai_runs, public.bdd_ai_drafts from anon, authenticated;
grant select on public.bdd_doc_requests, public.bdd_ai_digests, public.bdd_ai_runs, public.bdd_ai_drafts to authenticated;

-- ---------------------------------------------------------------------
-- The scoring matrix (100 points) and tiers. Fixed here so the AI cannot change them.
-- ---------------------------------------------------------------------
create or replace function private.bdd_matrix() returns jsonb language sql immutable as $$
  select '[
    {"area":"Founder quality and execution","max":15},
    {"area":"Problem strength","max":10},
    {"area":"Customer and ICP clarity","max":10},
    {"area":"Evidence and traction","max":15},
    {"area":"Market opportunity","max":10},
    {"area":"Business model","max":10},
    {"area":"Unit economics and path to profit","max":10},
    {"area":"Competition and defensibility","max":7},
    {"area":"Financial discipline","max":7},
    {"area":"Funding ask, use of funds and milestones","max":6}
  ]'::jsonb
$$;
create or replace function private.bdd_tier(p_total integer) returns text language sql immutable as $$
  select case when p_total >= 80 then 'A' when p_total >= 65 then 'B' when p_total >= 50 then 'C' else 'D' end
$$;
-- Clamp every score to its maximum and fix the area names, then total them.
create or replace function private.bdd_normalise(p_report jsonb) returns jsonb
language plpgsql immutable as $$
declare m jsonb := private.bdd_matrix(); i int; sc jsonb := '[]'::jsonb; src jsonb; v numeric; mx numeric; tot numeric := 0; row_ jsonb;
begin
  for i in 0..9 loop
    src := coalesce(p_report->'scores'->i, '{}'::jsonb);
    mx := (m->i->>'max')::numeric;
    begin v := (src->>'score')::numeric; exception when others then v := 0; end;
    v := least(greatest(round(coalesce(v, 0)), 0), mx);
    tot := tot + v;
    row_ := jsonb_build_object('area', m->i->>'area', 'max', mx, 'score', v,
             'interpretation', left(coalesce(src->>'interpretation', ''), 1200),
             'evidence', left(coalesce(src->>'evidence', ''), 1200));
    sc := sc || jsonb_build_array(row_);
  end loop;
  return jsonb_set(jsonb_set(jsonb_set(p_report, '{scores}', sc), '{total}', to_jsonb(tot::int)), '{tier}', to_jsonb(private.bdd_tier(tot::int)));
end $$;
revoke all on function private.bdd_matrix(), private.bdd_tier(integer), private.bdd_normalise(jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Document requests: staff functions
-- ---------------------------------------------------------------------
create or replace function public.bdd_req_add(p_app uuid, p_title text, p_detail text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare rid uuid; pos int; t text := btrim(coalesce(p_title,''));
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if not private.bdd_open(p_app) then raise exception 'This startup is not at the BDD step'; end if;
  if char_length(t) < 2 then raise exception 'Enter what the startup should upload'; end if;
  select coalesce(max(position), 0) + 1 into pos from public.bdd_doc_requests where application_id = p_app;
  insert into public.bdd_doc_requests (application_id, title, detail, source, position, created_by)
    values (p_app, left(t, 200), nullif(left(btrim(coalesce(p_detail,'')), 1500), ''), 'staff', pos, auth.uid()) returning id into rid;
  return rid;
end $$;

create or replace function public.bdd_req_update(p_id uuid, p_title text, p_detail text) returns void
language plpgsql security definer set search_path = public as $$
declare r public.bdd_doc_requests; t text := btrim(coalesce(p_title,''));
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  select * into r from public.bdd_doc_requests where id = p_id;
  if not found then raise exception 'Not found'; end if;
  if r.status <> 'proposed' then raise exception 'Only requests that are not yet sent can be edited'; end if;
  if char_length(t) < 2 then raise exception 'Enter what the startup should upload'; end if;
  update public.bdd_doc_requests set title = left(t, 200), detail = nullif(left(btrim(coalesce(p_detail,'')), 1500), '') where id = p_id;
end $$;

create or replace function public.bdd_req_drop(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r public.bdd_doc_requests;
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  select * into r from public.bdd_doc_requests where id = p_id;
  if not found then raise exception 'Not found'; end if;
  update public.bdd_doc_requests set status = 'dropped' where id = p_id;
  if r.status = 'approved' then
    perform private.audit_event('bdd.request_dropped', 'Withdrew a document request: ' || r.title, r.application_id, auth.uid(), jsonb_build_object('request', p_id));
  end if;
end $$;

-- Approve every proposed request for this startup: from now the startup sees them and can upload.
create or replace function public.bdd_req_approve(p_app uuid) returns integer
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if not private.bdd_open(p_app) then raise exception 'This startup is not at the BDD step'; end if;
  update public.bdd_doc_requests set status = 'approved', approved_by = auth.uid(), approved_at = now()
   where application_id = p_app and status = 'proposed';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'There are no new requests to send'; end if;
  perform private.audit_event('bdd.requests_approved', n || ' document request(s) approved for the startup', p_app, auth.uid(), jsonb_build_object('count', n));
  return n;
end $$;

-- Applicant: a short note on a request ("we do not have this", "will upload next week").
create or replace function public.bdd_req_reply(p_id uuid, p_note text) returns void
language plpgsql security definer set search_path = public as $$
declare r public.bdd_doc_requests;
begin
  select * into r from public.bdd_doc_requests where id = p_id and status = 'approved';
  if not found or not private.is_own_app(r.application_id) then raise exception 'Not allowed'; end if;
  if not private.bdd_open(r.application_id) then raise exception 'This request is closed'; end if;
  update public.bdd_doc_requests set applicant_note = nullif(left(btrim(coalesce(p_note,'')), 1000), ''), note_at = now() where id = p_id;
end $$;

-- May the signed-in applicant upload against this request right now?
create or replace function private.can_answer_request(p_app uuid, p_req uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select p_req is not null and exists (
    select 1 from public.bdd_doc_requests r join public.applications a on a.id = r.application_id
     where r.id = p_req and r.application_id = p_app and r.status = 'approved'
       and a.applicant_id = auth.uid() and private.bdd_open(a.id));
$$;
create or replace function private.has_open_requests() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.bdd_doc_requests r join public.applications a on a.id = r.application_id
                  where a.applicant_id = auth.uid() and r.status = 'approved' and private.bdd_open(a.id));
$$;
revoke all on function private.can_answer_request(uuid, uuid), private.has_open_requests() from public, anon;
grant execute on function private.can_answer_request(uuid, uuid), private.has_open_requests() to authenticated;

drop policy if exists d_owner_insert on public.documents;
drop policy if exists d_owner_delete on public.documents;
create policy d_owner_insert on public.documents for insert to authenticated
  with check (not uploaded_by_staff and split_part(path, '/', 1) = auth.uid()::text
              and (private.is_own_draft(application_id)
                   or (kind = 'dpiit_certificate' and private.is_own_detailed_draft(application_id))
                   or (kind = 'bdd_requested' and private.can_answer_request(application_id, request_id))));
create policy d_owner_delete on public.documents for delete to authenticated
  using (not uploaded_by_staff
         and (private.is_own_draft(application_id)
              or (kind = 'dpiit_certificate' and private.is_own_detailed_draft(application_id))
              or (kind = 'bdd_requested' and private.can_answer_request(application_id, request_id))));

drop policy if exists "scst applicant upload" on storage.objects;
drop policy if exists "scst applicant delete" on storage.objects;
create policy "scst applicant upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs'
              and (storage.foldername(name))[1] = auth.uid()::text
              and (exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft')
                   or (name ~ '/dpiit_certificate-[^/]*$' and private.has_open_detailed())
                   or (name ~ '/bddreq-[^/]*$' and private.has_open_requests())));
create policy "scst applicant delete" on storage.objects for delete to authenticated
  using (bucket_id = 'application-docs'
         and (storage.foldername(name))[1] = auth.uid()::text
         and (exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft')
              or (name ~ '/dpiit_certificate-[^/]*$' and private.has_open_detailed())
              or (name ~ '/bddreq-[^/]*$' and private.has_open_requests())));

-- ---------------------------------------------------------------------
-- Audit
-- ---------------------------------------------------------------------
create or replace function private.audit_documents() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and new.uploaded_by_staff then
    perform private.audit_event('document.attached', 'Attached ' || new.kind || ': ' || coalesce(new.file_name, ''), new.application_id, auth.uid(), jsonb_build_object('kind', new.kind, 'name', new.file_name));
  elsif tg_op = 'DELETE' and old.uploaded_by_staff then
    perform private.audit_event('document.removed', 'Removed ' || old.kind || ': ' || coalesce(old.file_name, ''), old.application_id, auth.uid(), jsonb_build_object('kind', old.kind, 'name', old.file_name));
  elsif tg_op = 'INSERT' and new.kind = 'bdd_requested' then
    perform private.audit_event('document.requested_upload', 'Startup uploaded a requested document: ' || coalesce(new.file_name, ''), new.application_id, auth.uid(), jsonb_build_object('name', new.file_name, 'request', new.request_id));
  elsif tg_op = 'DELETE' and old.kind = 'bdd_requested' then
    perform private.audit_event('document.requested_removed', 'Startup removed a requested document: ' || coalesce(old.file_name, ''), old.application_id, auth.uid(), jsonb_build_object('name', old.file_name));
  end if;
  return null;
end $$;

create or replace function private.audit_bdd_ai_run() returns trigger
language plpgsql security definer set search_path = public as $$
declare lbl text := case new.kind when 'digest' then 'document reading' when 'brief' then 'pre-meeting brief' when 'requests' then 'document request proposals'
                                  when 'notes' then 'meeting notes' else 'BDD report draft' end;
begin
  if tg_op = 'INSERT' then
    perform private.audit_event('bdd.ai_started', 'AI ' || lbl || ' started', new.application_id, new.requested_by, jsonb_build_object('run', new.id, 'kind', new.kind, 'model', new.model));
  elsif new.status is distinct from old.status and new.status = 'done' then
    perform private.audit_event('bdd.ai_done', 'AI ' || lbl || ' finished', new.application_id, new.requested_by, jsonb_build_object('run', new.id, 'kind', new.kind, 'model', new.model, 'inputs', new.inputs));
  elsif new.status is distinct from old.status and new.status = 'failed' then
    perform private.audit_event('bdd.ai_failed', 'AI ' || lbl || ' failed', new.application_id, new.requested_by, jsonb_build_object('run', new.id, 'kind', new.kind));
  end if;
  return null;
end $$;
drop trigger if exists audit_bdd_ai_run on public.bdd_ai_runs;
create trigger audit_bdd_ai_run after insert or update on public.bdd_ai_runs for each row execute function private.audit_bdd_ai_run();
revoke all on function private.audit_documents(), private.audit_bdd_ai_run() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- The AI-drafted report: edit, then submit for a second person to confirm
-- ---------------------------------------------------------------------
create or replace function public.bdd_ai_save(p_app uuid, p_report jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cur public.bdd_reports; rep jsonb;
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if not exists (select 1 from public.bdd_ai_drafts where application_id = p_app) then raise exception 'There is no AI draft yet'; end if;
  if jsonb_typeof(p_report) <> 'object' or octet_length(p_report::text) > 400000 then raise exception 'The report is too large or not valid'; end if;
  select * into cur from public.bdd_reports where application_id = p_app;
  if found and cur.status = 'confirmed' then raise exception 'The fund team has already confirmed this report'; end if;
  rep := private.bdd_normalise(p_report);
  update public.bdd_ai_drafts set report = rep, total = (rep->>'total')::int, tier = rep->>'tier', edited_by = auth.uid(), edited_at = now() where application_id = p_app;
  perform private.audit_event('bdd.ai_edited', 'AI-drafted BDD report edited', p_app, auth.uid(), jsonb_build_object('total', rep->>'total', 'tier', rep->>'tier'));
  return jsonb_build_object('total', (rep->>'total')::int, 'tier', rep->>'tier');
end $$;

create or replace function public.bdd_ai_submit(p_app uuid, p_outcome text, p_amount numeric, p_observations text, p_reviewed boolean) returns void
language plpgsql security definer set search_path = public as $$
declare cur public.bdd_reports; d public.bdd_ai_drafts;
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if not private.bdd_open(p_app) then raise exception 'This startup is not at the BDD step'; end if;
  select * into d from public.bdd_ai_drafts where application_id = p_app;
  if not found then raise exception 'There is no AI draft yet'; end if;
  if p_reviewed is not true then raise exception 'Confirm that you have read the whole report'; end if;
  if p_outcome not in ('selected','rejected','deferred') then raise exception 'Choose an outcome: selected, rejected or deferred'; end if;
  if coalesce(btrim(p_observations),'') = '' then raise exception 'Write the key observations'; end if;
  if p_outcome = 'selected' and (p_amount is null or p_amount <= 0) then raise exception 'Enter the funding you recommend'; end if;
  select * into cur from public.bdd_reports where application_id = p_app;
  if found and cur.status = 'confirmed' then raise exception 'The fund team has already confirmed this report'; end if;
  insert into public.bdd_reports (application_id, partner_id, outcome, recommended_amount, observations, report_doc_id, status, submitted_at,
                                  decided_by, decided_at, decision, decision_note, source, prepared_by)
    values (p_app, null, p_outcome, case when p_outcome = 'selected' then p_amount end, btrim(p_observations), null, 'submitted', now(), null, null, null, null, 'ai', auth.uid())
    on conflict (application_id) do update set partner_id = null, outcome = excluded.outcome, recommended_amount = excluded.recommended_amount,
      observations = excluded.observations, report_doc_id = null, status = 'submitted', submitted_at = now(),
      decided_by = null, decided_at = null, decision = null, decision_note = null, source = 'ai', prepared_by = auth.uid();
  perform private.audit_event('bdd.report_submitted', 'AI-prepared BDD report submitted for confirmation: ' || p_outcome, p_app, auth.uid(),
    jsonb_build_object('outcome', p_outcome, 'amount', case when p_outcome = 'selected' then p_amount end, 'total', d.total, 'tier', d.tier, 'source', 'ai'));
end $$;

-- Patched from stage 4: reports now record who prepared them, and a different person must confirm an AI report.
create or replace function public.bdd_submit_report(p_app uuid, p_outcome text, p_amount numeric, p_observations text,
                                                    p_path text, p_file_name text, p_size bigint) returns void
language plpgsql security definer set search_path = public as $$
declare cur public.bdd_reports; did uuid;
begin
  if not private.is_bdd_partner() or not private.is_assigned(p_app) then raise exception 'Not allowed'; end if;
  if not private.bdd_open(p_app) then raise exception 'This startup is no longer at the BDD step'; end if;
  if p_outcome not in ('selected','rejected','deferred') then raise exception 'Choose an outcome: selected, rejected or deferred'; end if;
  if coalesce(btrim(p_observations),'') = '' then raise exception 'Write your key observations'; end if;
  if p_outcome = 'selected' and (p_amount is null or p_amount <= 0) then raise exception 'Enter the funding you recommend'; end if;
  select * into cur from public.bdd_reports where application_id = p_app;
  if found and cur.status = 'confirmed' then raise exception 'The fund team has already confirmed this report'; end if;
  if p_path is not null then
    if p_path !~ ('^bdd/' || p_app::text || '/[^/]+$') then raise exception 'Invalid file'; end if;
    insert into public.documents (application_id, kind, uploaded_by_staff, path, file_name, size_bytes, uploaded_by)
      values (p_app, 'bdd_report', true, p_path, left(p_file_name, 200), p_size, auth.uid()) returning id into did;
  else
    did := cur.report_doc_id;
  end if;
  if did is null then raise exception 'Upload the detailed report (PDF)'; end if;
  insert into public.bdd_reports (application_id, partner_id, outcome, recommended_amount, observations, report_doc_id, status, submitted_at,
                                  decided_by, decided_at, decision, decision_note, source, prepared_by)
    values (p_app, auth.uid(), p_outcome, case when p_outcome = 'selected' then p_amount end, btrim(p_observations), did, 'submitted', now(), null, null, null, null, 'partner', null)
    on conflict (application_id) do update set partner_id = excluded.partner_id, outcome = excluded.outcome,
      recommended_amount = excluded.recommended_amount, observations = excluded.observations, report_doc_id = excluded.report_doc_id,
      status = 'submitted', submitted_at = now(), decided_by = null, decided_at = null, decision = null, decision_note = null,
      source = 'partner', prepared_by = null;
  perform private.audit_event('bdd.report_submitted', 'BDD report submitted: ' || p_outcome, p_app, auth.uid(),
    jsonb_build_object('outcome', p_outcome, 'amount', case when p_outcome = 'selected' then p_amount end));
end $$;


create or replace function public.bdd_decide(p_app uuid, p_action text, p_note text default null) returns void
language plpgsql security definer set search_path = public as $$
declare b public.bdd_reports; pname text; r public.reviews; note text := nullif(btrim(coalesce(p_note,'')), '');
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if p_action not in ('accept','reject','return') then raise exception 'Unknown action'; end if;
  select * into r from public.reviews where application_id = p_app;
  if not found or r.stage <> 'bdd' or r.status <> 'active' then raise exception 'This application is not at the BDD step'; end if;
  select * into b from public.bdd_reports where application_id = p_app;
  if not found then raise exception 'The BDD partner has not submitted a report yet'; end if;
  if b.status = 'returned' then raise exception 'The report was sent back and has not been resubmitted'; end if;
  if p_action = 'accept' and b.outcome <> 'selected' and note is null then
    raise exception 'The partner did not recommend selection. Enter a note explaining why you are moving it forward';
  end if;
  if p_action in ('reject','return') and note is null then raise exception 'Enter a note'; end if;
  if b.source = 'ai' and b.prepared_by = auth.uid() then
    raise exception 'A different team member must confirm an AI-prepared report';
  end if;
  if b.source = 'ai' then
    select 'AI analyst, prepared by ' || coalesce(nullif(full_name,''), email) into pname from public.staff where user_id = b.prepared_by;
  else
    select coalesce(nullif(full_name,''), email) into pname from public.staff where user_id = b.partner_id;
  end if;

  perform set_config('scst.audit_quiet', 'on', true);
  if p_action = 'accept' then
    update public.reviews set stage = 'ic', status = 'active', stage_since = now(), closed_reason = null, closed_at_step = null, closed_at = null,
      data = jsonb_set(coalesce(data,'{}'::jsonb), '{bdd}', coalesce(data->'bdd','{}'::jsonb) || jsonb_build_object(
        'partner', coalesce(pname,''), 'imReceivedOn', to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD'),
        'recommendedAmount', b.recommended_amount, 'observations', b.observations, 'outcome', b.outcome, 'confirmedNote', note))
      where application_id = p_app;
  elsif p_action = 'reject' then
    update public.reviews set status = 'rejected', closed_reason = 'BDD: ' || note, closed_at_step = 'bdd', closed_at = now(),
      data = jsonb_set(coalesce(data,'{}'::jsonb), '{bdd}', coalesce(data->'bdd','{}'::jsonb) || jsonb_build_object(
        'partner', coalesce(pname,''), 'imReceivedOn', to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD'),
        'recommendedAmount', b.recommended_amount, 'observations', b.observations, 'outcome', b.outcome))
      where application_id = p_app;
  end if;
  perform set_config('scst.audit_quiet', '', true);

  update public.bdd_reports set status = case p_action when 'return' then 'returned' else 'confirmed' end,
    decision = case p_action when 'accept' then 'accepted' when 'reject' then 'rejected' else 'returned' end,
    decided_by = auth.uid(), decided_at = now(), decision_note = note where application_id = p_app;
  perform private.audit_event('bdd.' || case p_action when 'accept' then 'accepted' when 'reject' then 'rejected' else 'returned' end,
    case p_action when 'accept' then 'BDD report accepted: moved to IC' when 'reject' then 'Rejected after BDD' else 'BDD report sent back to the partner' end
      || coalesce(': ' || note, ''), p_app, auth.uid(), jsonb_build_object('outcome', b.outcome, 'note', note));
  insert into public.activity (application_id, actor, actor_label, text)
    values (p_app, auth.uid(), null, case p_action when 'accept' then 'BDD report accepted: moved to the Investment Committee'
      when 'reject' then 'Rejected after BDD: ' || note else 'BDD report sent back to the partner: ' || note end);
end $$;


revoke all on function public.bdd_req_add(uuid, text, text), public.bdd_req_update(uuid, text, text), public.bdd_req_drop(uuid), public.bdd_req_approve(uuid),
  public.bdd_req_reply(uuid, text), public.bdd_ai_save(uuid, jsonb), public.bdd_ai_submit(uuid, text, numeric, text, boolean),
  public.bdd_submit_report(uuid, text, numeric, text, text, text, bigint), public.bdd_decide(uuid, text, text) from public, anon;
grant execute on function public.bdd_req_add(uuid, text, text), public.bdd_req_update(uuid, text, text), public.bdd_req_drop(uuid), public.bdd_req_approve(uuid),
  public.bdd_req_reply(uuid, text), public.bdd_ai_save(uuid, jsonb), public.bdd_ai_submit(uuid, text, numeric, text, boolean),
  public.bdd_submit_report(uuid, text, numeric, text, text, text, bigint), public.bdd_decide(uuid, text, text) to authenticated;
