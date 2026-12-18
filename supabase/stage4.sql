-- =====================================================================
-- Stage 4: Business due diligence (BDD) with outside partners
--   * BDD partners sign in individually and see ONLY the startups assigned to them
--   * Google Meet meetings are created by the portal (edge function bdd-meeting, through
--     Google Calendar) and the transcript is saved back against the meeting
--   * The partner records an outcome (selected / rejected / deferred) and uploads the
--     detailed report. This is a recommendation: the fund team confirms it, which moves
--     the application to the Investment Committee, closes it, or sends it back.
-- Applied to the live project as migration scst_fund_stage4_bdd.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Roles: a BDD partner is NOT fund-team staff. is_staff() now means reviewer or admin,
-- so every existing policy (applications, founders, reviews, audit...) stays closed to partners.
-- ---------------------------------------------------------------------
alter table public.staff drop constraint if exists staff_role_check;
alter table public.staff add constraint staff_role_check check (role in ('reviewer','admin','bdd_partner'));

create or replace function private.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and role in ('reviewer','admin'));
$$;
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and role = 'admin');
$$;
create or replace function private.is_bdd_partner() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and role = 'bdd_partner');
$$;

-- The audit trail must be able to record a partner as the actor.
alter table public.audit_log drop constraint if exists audit_log_actor_role_check;
alter table public.audit_log add constraint audit_log_actor_role_check
  check (actor_role in ('admin','reviewer','bdd_partner','applicant','system'));

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------
create table if not exists public.bdd_invites (
  email       text primary key check (email = lower(email)),
  full_name   text,
  firm        text,
  invited_by  uuid default auth.uid(),
  invited_at  timestamptz not null default now(),
  claimed_at  timestamptz
);

create table if not exists public.bdd_assignments (
  id             uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  partner_id     uuid not null references public.staff(user_id) on delete cascade,
  assigned_by    uuid default auth.uid(),
  assigned_at    timestamptz not null default now(),
  active         boolean not null default true,
  unique (application_id, partner_id)
);
create index if not exists bdd_assign_partner_idx on public.bdd_assignments(partner_id) where active;

create table if not exists public.bdd_meetings (
  id               uuid primary key default gen_random_uuid(),
  application_id   uuid not null references public.applications(id) on delete cascade,
  partner_id       uuid references public.staff(user_id) on delete set null,
  topic            text not null,
  starts_at        timestamptz not null,
  duration_min     integer not null default 60 check (duration_min between 15 and 480),
  event_id         text,
  meeting_code     text,
  join_url         text,
  status           text not null default 'scheduled' check (status in ('scheduled','held','cancelled')),
  transcript_status text not null default 'none' check (transcript_status in ('none','waiting','ready','unavailable')),
  transcript_text  text,
  transcript_at    timestamptz,
  invited_emails   text[] not null default '{}',
  created_by       uuid,
  created_at       timestamptz not null default now()
);
create index if not exists bdd_meet_app_idx on public.bdd_meetings(application_id, starts_at desc);
create index if not exists bdd_meet_code_idx on public.bdd_meetings(meeting_code);

create table if not exists public.bdd_reports (
  application_id  uuid primary key references public.applications(id) on delete cascade,
  partner_id      uuid references public.staff(user_id) on delete set null,
  outcome         text not null check (outcome in ('selected','rejected','deferred')),
  recommended_amount numeric check (recommended_amount is null or (recommended_amount >= 0 and recommended_amount <= 1e13)),
  observations    text,
  report_doc_id   uuid references public.documents(id) on delete set null,
  status          text not null default 'submitted' check (status in ('submitted','confirmed','returned')),
  submitted_at    timestamptz not null default now(),
  decided_by      uuid,
  decided_at      timestamptz,
  decision        text check (decision is null or decision in ('accepted','rejected','returned')),
  decision_note   text
);

alter table public.bdd_invites     enable row level security;
alter table public.bdd_assignments enable row level security;
alter table public.bdd_meetings    enable row level security;
alter table public.bdd_reports     enable row level security;

drop policy if exists bi_staff_read on public.bdd_invites;
drop policy if exists ba_staff_read on public.bdd_assignments;
drop policy if exists bm_staff_read on public.bdd_meetings;
drop policy if exists br_staff_read on public.bdd_reports;
create policy bi_staff_read on public.bdd_invites     for select to authenticated using (private.is_staff());
create policy ba_staff_read on public.bdd_assignments for select to authenticated using (private.is_staff());
create policy bm_staff_read on public.bdd_meetings    for select to authenticated using (private.is_staff());
create policy br_staff_read on public.bdd_reports     for select to authenticated using (private.is_staff());
-- No direct writes from the browser: every change goes through the functions below or the edge function.
revoke all on public.bdd_invites, public.bdd_assignments, public.bdd_meetings, public.bdd_reports from anon, authenticated;
grant select on public.bdd_invites, public.bdd_assignments, public.bdd_meetings, public.bdd_reports to authenticated;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function private.is_assigned(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.bdd_assignments a join public.staff s on s.user_id = a.partner_id
                  where a.application_id = p_app and a.partner_id = auth.uid() and a.active and s.role = 'bdd_partner');
$$;
create or replace function private.bdd_open(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.reviews r where r.application_id = p_app and r.stage = 'bdd' and r.status = 'active');
$$;
revoke all on function private.is_bdd_partner(), private.is_assigned(uuid), private.bdd_open(uuid) from public, anon;
grant execute on function private.is_bdd_partner(), private.is_assigned(uuid), private.bdd_open(uuid) to authenticated;

-- Used by the bdd-meeting edge function (service role only): who may schedule for this startup?
create or replace function public.bdd_may_manage(p_user uuid, p_app uuid) returns text
language sql stable security definer set search_path = public as $$
  select case
    when exists (select 1 from public.staff where user_id = p_user and role in ('reviewer','admin')) then 'staff'
    when exists (select 1 from public.bdd_assignments a join public.staff s on s.user_id = a.partner_id
                  where a.application_id = p_app and a.partner_id = p_user and a.active and s.role = 'bdd_partner') then 'partner'
    else null end;
$$;
revoke all on function public.bdd_may_manage(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Storage: partners read the applicant's documents for assigned startups only,
-- and upload their report under bdd/<application id>/
-- ---------------------------------------------------------------------
drop policy if exists "scst partner read"   on storage.objects;
drop policy if exists "scst partner upload" on storage.objects;
create policy "scst partner read" on storage.objects for select to authenticated
  using (bucket_id = 'application-docs' and private.is_bdd_partner()
         and exists (select 1 from public.documents d
                      where d.path = name and private.is_assigned(d.application_id)
                        and (not d.uploaded_by_staff or d.kind = 'bdd_report')));
create policy "scst partner upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs' and private.is_bdd_partner()
              and (storage.foldername(name))[1] = 'bdd'
              and (storage.foldername(name))[2] ~ '^[0-9a-f-]{36}$'
              and private.is_assigned(((storage.foldername(name))[2])::uuid)
              and private.bdd_open(((storage.foldername(name))[2])::uuid));

-- ---------------------------------------------------------------------
-- Audit: invitations, assignments, meetings
-- ---------------------------------------------------------------------
create or replace function private.audit_bdd_assign() returns trigger
language plpgsql security definer set search_path = public as $$
declare nm text;
begin
  select coalesce(nullif(full_name,''), email) into nm from public.staff where user_id = new.partner_id;
  if tg_op = 'INSERT' then
    perform private.audit_event('bdd.assigned', 'Assigned to BDD partner ' || coalesce(nm,''), new.application_id, auth.uid(), jsonb_build_object('partner', nm));
  elsif old.active and not new.active then
    perform private.audit_event('bdd.unassigned', 'Removed BDD partner ' || coalesce(nm,''), new.application_id, auth.uid(), jsonb_build_object('partner', nm));
  elsif not old.active and new.active then
    perform private.audit_event('bdd.assigned', 'Assigned to BDD partner ' || coalesce(nm,''), new.application_id, auth.uid(), jsonb_build_object('partner', nm));
  end if;
  return null;
end $$;
drop trigger if exists audit_bdd_assign on public.bdd_assignments;
create trigger audit_bdd_assign after insert or update on public.bdd_assignments for each row execute function private.audit_bdd_assign();

create or replace function private.audit_bdd_meeting() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform private.audit_event('bdd.meeting_scheduled', 'Meeting scheduled for ' || to_char(new.starts_at at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI') || ' IST',
      new.application_id, new.created_by, jsonb_build_object('topic', new.topic, 'meeting_code', new.meeting_code));
  elsif new.transcript_status is distinct from old.transcript_status and new.transcript_status = 'ready' then
    perform private.audit_event('bdd.transcript_saved', 'Meeting transcript saved', new.application_id, null, jsonb_build_object('meeting', new.id));
  elsif new.status is distinct from old.status then
    perform private.audit_event('bdd.meeting_' || new.status, 'Meeting marked ' || new.status, new.application_id, null, jsonb_build_object('meeting', new.id));
  end if;
  return null;
end $$;
drop trigger if exists audit_bdd_meeting on public.bdd_meetings;
create trigger audit_bdd_meeting after insert or update on public.bdd_meetings for each row execute function private.audit_bdd_meeting();

revoke all on function private.audit_bdd_assign(), private.audit_bdd_meeting() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Who am I? Also claims an invitation on the partner's first sign-in.
-- ---------------------------------------------------------------------
create or replace function public.bdd_whoami() returns jsonb
language plpgsql security definer set search_path = public as $$
declare em text; s public.staff; inv public.bdd_invites;
begin
  if auth.uid() is null then return null; end if;
  select s2.* into s from public.staff s2 where s2.user_id = auth.uid();
  if found then
    return jsonb_build_object('role', s.role, 'name', coalesce(nullif(s.full_name,''), s.email), 'email', s.email);
  end if;
  select lower(u.email) into em from auth.users u where u.id = auth.uid();
  select * into inv from public.bdd_invites where email = em;
  if not found then return null; end if;
  insert into public.staff (user_id, email, full_name, role) values (auth.uid(), em, coalesce(inv.full_name, em), 'bdd_partner');
  update public.bdd_invites set claimed_at = now() where email = em;
  return jsonb_build_object('role', 'bdd_partner', 'name', coalesce(nullif(inv.full_name,''), em), 'email', em);
end $$;
revoke all on function public.bdd_whoami() from public, anon;
grant execute on function public.bdd_whoami() to authenticated;

-- ---------------------------------------------------------------------
-- Fund team: invite a partner login, assign / unassign startups
-- ---------------------------------------------------------------------
create or replace function public.bdd_invite(p_email text, p_name text, p_firm text default null) returns void
language plpgsql security definer set search_path = public as $$
declare em text := lower(btrim(coalesce(p_email,'')));
begin
  if not private.is_admin() then raise exception 'Only an admin can add BDD partners'; end if;
  if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address'; end if;
  if coalesce(btrim(p_name),'') = '' then raise exception 'Enter the partner''s name'; end if;
  if exists (select 1 from public.staff s where lower(s.email) = em and s.role <> 'bdd_partner') then
    raise exception 'That email already belongs to a fund-team login';
  end if;
  insert into public.bdd_invites (email, full_name, firm) values (em, btrim(p_name), nullif(btrim(coalesce(p_firm,'')),''))
    on conflict (email) do update set full_name = excluded.full_name, firm = excluded.firm;
  perform private.audit_event('bdd.partner_invited', 'Invited BDD partner ' || btrim(p_name) || ' (' || em || ')', null, auth.uid(), jsonb_build_object('email', em));
end $$;

create or replace function public.bdd_remove_partner(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.staff;
begin
  if not private.is_admin() then raise exception 'Only an admin can remove BDD partners'; end if;
  select * into s from public.staff where user_id = p_user and role = 'bdd_partner';
  if not found then raise exception 'Not a BDD partner'; end if;
  update public.bdd_assignments set active = false where partner_id = p_user and active;
  delete from public.staff where user_id = p_user;       -- audit_staff records the removal
  delete from public.bdd_invites where email = lower(s.email);
end $$;

create or replace function public.bdd_assign(p_app uuid, p_partner uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if not exists (select 1 from public.staff where user_id = p_partner and role = 'bdd_partner') then raise exception 'Choose a BDD partner'; end if;
  if not private.bdd_open(p_app) then raise exception 'This application is not at the BDD step'; end if;
  insert into public.bdd_assignments (application_id, partner_id) values (p_app, p_partner)
    on conflict (application_id, partner_id) do update set active = true, assigned_by = auth.uid(), assigned_at = now();
end $$;

create or replace function public.bdd_unassign(p_app uuid, p_partner uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  update public.bdd_assignments set active = false where application_id = p_app and partner_id = p_partner and active;
end $$;

revoke all on function public.bdd_invite(text, text, text), public.bdd_remove_partner(uuid), public.bdd_assign(uuid, uuid), public.bdd_unassign(uuid, uuid) from public, anon;
grant execute on function public.bdd_invite(text, text, text), public.bdd_remove_partner(uuid), public.bdd_assign(uuid, uuid), public.bdd_unassign(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- Partner: list and open assigned startups. These return a curated view only:
-- no screening notes, review data, other startups or fund-team activity.
-- ---------------------------------------------------------------------
create or replace function public.bdd_my_startups() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not private.is_bdd_partner() then raise exception 'Not allowed'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'id', a.id, 'app_no', a.app_no, 'legal_name', a.legal_name, 'sector', a.sector, 'fy', a.fy,
        'open', (r.stage = 'bdd' and r.status = 'active'),
        'assigned_at', x.assigned_at,
        'report_status', br.status, 'outcome', br.outcome,
        'next_meeting', (select min(m.starts_at) from public.bdd_meetings m where m.application_id = a.id and m.status = 'scheduled' and m.starts_at > now() - interval '2 hours'))
      order by x.assigned_at desc)
    from public.bdd_assignments x
    join public.applications a on a.id = x.application_id
    join public.reviews r on r.application_id = a.id
    left join public.bdd_reports br on br.application_id = a.id
    where x.partner_id = auth.uid() and x.active), '[]'::jsonb);
end $$;

create or replace function public.bdd_startup(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare o jsonb;
begin
  if not private.is_bdd_partner() or not private.is_assigned(p_id) then raise exception 'Not allowed'; end if;
  select jsonb_build_object(
    'application', (select jsonb_build_object(
        'id', a.id, 'app_no', a.app_no, 'fy', a.fy, 'legal_name', a.legal_name, 'brand_name', a.brand_name, 'entity_type', a.entity_type,
        'cin', a.cin, 'incorporation_date', a.incorporation_date, 'address', a.address, 'district', a.district, 'sector', a.sector,
        'website', a.website, 'dpiit_no', a.dpiit_no, 'startuptn_id', a.startuptn_id, 'applicant_name', a.applicant_name, 'mobile', a.mobile,
        'applicant_email', a.applicant_email, 'problem', a.problem, 'solution', a.solution, 'business_model', a.business_model,
        'revenue_model', a.revenue_model, 'traction', a.traction, 'ask_amount', a.ask_amount)
        from public.applications a where a.id = p_id),
    'review', (select jsonb_build_object('stage', r.stage, 'status', r.status) from public.reviews r where r.application_id = p_id),
    'founders', coalesce((select jsonb_agg(jsonb_build_object('full_name', f.full_name, 'designation', f.designation, 'email', f.email, 'phone', f.phone,
        'community', f.community, 'equity_pct', f.equity_pct, 'has_control', f.has_control, 'background', f.background, 'linkedin', f.linkedin) order by f.position)
        from public.founders f where f.application_id = p_id), '[]'::jsonb),
    'detailed', (select to_jsonb(d) - 'id' - 'application_id' - 'created_at' - 'updated_at' from public.detailed_applications d where d.application_id = p_id and d.status = 'submitted'),
    'documents', coalesce((select jsonb_agg(jsonb_build_object('id', d.id, 'kind', d.kind, 'file_name', d.file_name, 'path', d.path, 'uploaded_at', d.uploaded_at) order by d.uploaded_at)
        from public.documents d where d.application_id = p_id and (not d.uploaded_by_staff or d.kind = 'bdd_report')), '[]'::jsonb),
    'meetings', coalesce((select jsonb_agg(jsonb_build_object('id', m.id, 'topic', m.topic, 'starts_at', m.starts_at, 'duration_min', m.duration_min,
        'join_url', m.join_url, 'status', m.status, 'transcript_status', m.transcript_status, 'transcript_at', m.transcript_at,
        'has_transcript', m.transcript_text is not null) order by m.starts_at desc)
        from public.bdd_meetings m where m.application_id = p_id), '[]'::jsonb),
    'report', (select jsonb_build_object('outcome', b.outcome, 'recommended_amount', b.recommended_amount, 'observations', b.observations, 'status', b.status,
        'submitted_at', b.submitted_at, 'decision_note', case when b.status = 'returned' then b.decision_note end, 'report_doc_id', b.report_doc_id)
        from public.bdd_reports b where b.application_id = p_id)
  ) into o;
  return o;
end $$;

create or replace function public.bdd_transcript(p_meeting uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare m public.bdd_meetings;
begin
  select * into m from public.bdd_meetings where id = p_meeting;
  if not found then raise exception 'Meeting not found'; end if;
  if not (private.is_staff() or (private.is_bdd_partner() and private.is_assigned(m.application_id))) then raise exception 'Not allowed'; end if;
  return m.transcript_text;
end $$;

-- The partner's outcome and report. It is a recommendation; the fund team confirms it.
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
                                  decided_by, decided_at, decision, decision_note)
    values (p_app, auth.uid(), p_outcome, case when p_outcome = 'selected' then p_amount end, btrim(p_observations), did, 'submitted', now(), null, null, null, null)
    on conflict (application_id) do update set partner_id = excluded.partner_id, outcome = excluded.outcome,
      recommended_amount = excluded.recommended_amount, observations = excluded.observations, report_doc_id = excluded.report_doc_id,
      status = 'submitted', submitted_at = now(), decided_by = null, decided_at = null, decision = null, decision_note = null;
  perform private.audit_event('bdd.report_submitted', 'BDD report submitted: ' || p_outcome, p_app, auth.uid(),
    jsonb_build_object('outcome', p_outcome, 'amount', case when p_outcome = 'selected' then p_amount end));
end $$;

-- Fund team: accept (to IC), reject (close) or send back to the partner.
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
  select coalesce(nullif(full_name,''), email) into pname from public.staff where user_id = b.partner_id;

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

revoke all on function public.bdd_my_startups(), public.bdd_startup(uuid), public.bdd_transcript(uuid),
  public.bdd_submit_report(uuid, text, numeric, text, text, text, bigint), public.bdd_decide(uuid, text, text) from public, anon;
grant execute on function public.bdd_my_startups(), public.bdd_startup(uuid), public.bdd_transcript(uuid),
  public.bdd_submit_report(uuid, text, numeric, text, text, text, bigint), public.bdd_decide(uuid, text, text) to authenticated;


-- Opening a document is recorded for partners too (assigned startups only).
create or replace function public.audit_note(p_app uuid, p_action text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare nm text := left(coalesce(p_details->>'name', ''), 200);
begin
  if not (private.is_staff() or (private.is_bdd_partner() and private.is_assigned(p_app))) then raise exception 'Not allowed'; end if;
  if p_action <> 'document.viewed' then raise exception 'Unknown action'; end if;
  perform private.audit_event(p_action, 'Opened ' || coalesce(nullif(nm,''), 'a document'), p_app, auth.uid(),
    jsonb_build_object('name', nm, 'kind', left(coalesce(p_details->>'kind',''), 60)));
end $$;
revoke all on function public.audit_note(uuid, text, jsonb) from public, anon;
grant execute on function public.audit_note(uuid, text, jsonb) to authenticated;

-- Moving to BDD is now just a move; the partner is assigned afterwards from the BDD step.
