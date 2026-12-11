-- =====================================================================
-- Stage 1: initial application + screening (select / reject) + email log
-- Applied to the live project as migration scst_fund_stage1_screening.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Financial year helper (Indian FY runs April to March, e.g. 2026-27)
-- ---------------------------------------------------------------------
create or replace function private.fy_of(t timestamptz) returns text
language sql immutable set search_path = public as $$
  select case
    when extract(month from t at time zone 'Asia/Kolkata') >= 4
      then extract(year from t at time zone 'Asia/Kolkata')::int || '-' ||
           lpad(((extract(year from t at time zone 'Asia/Kolkata')::int + 1) % 100)::text, 2, '0')
    else (extract(year from t at time zone 'Asia/Kolkata')::int - 1) || '-' ||
           lpad((extract(year from t at time zone 'Asia/Kolkata')::int % 100)::text, 2, '0')
  end;
$$;
revoke all on function private.fy_of(timestamptz) from public, anon;
grant execute on function private.fy_of(timestamptz) to authenticated;

-- ---------------------------------------------------------------------
-- New application columns
-- ---------------------------------------------------------------------
alter table public.applications
  add column if not exists applicant_name   text,
  add column if not exists mobile           text,
  add column if not exists fy               text,
  add column if not exists screening_result text,
  add column if not exists screening_note   text,
  add column if not exists screened_at      timestamptz,
  add column if not exists screened_by      uuid;

update public.applications set fy = private.fy_of(coalesce(submitted_at, created_at)) where fy is null;
alter table public.applications alter column fy set not null;

alter table public.applications drop constraint if exists applications_screening_result_check;
alter table public.applications add constraint applications_screening_result_check
  check (screening_result is null or screening_result in ('selected','rejected'));

-- One application per applicant per financial year (a rejected applicant can apply again next FY)
alter table public.applications drop constraint if exists applications_applicant_id_key;
alter table public.applications drop constraint if exists applications_applicant_fy_key;
alter table public.applications add constraint applications_applicant_fy_key unique (applicant_id, fy);

create or replace function public.applications_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.applicant_id := auth.uid(); end if;
    new.status := 'draft'; new.app_no := null; new.submitted_at := null;
    new.fy := private.fy_of(now());
    new.screening_result := null; new.screening_note := null; new.screened_at := null; new.screened_by := null;
  elsif coalesce(current_setting('scst.allow_status', true), '') <> 'on' then
    new.status := old.status; new.app_no := old.app_no;
    new.submitted_at := old.submitted_at; new.applicant_id := old.applicant_id;
    new.fy := old.fy;
    new.screening_result := old.screening_result; new.screening_note := old.screening_note;
    new.screened_at := old.screened_at; new.screened_by := old.screened_by;
  end if;
  if new.consent_processing and new.consent_sharing and new.consent_at is null then
    new.consent_at := now();
  end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------------
-- Review stages: screening -> detailed -> detailed_review -> bdd -> ...
-- ---------------------------------------------------------------------
alter table public.reviews drop constraint if exists reviews_stage_check;
update public.reviews set stage = 'screening' where stage in ('validation','pitch');
alter table public.reviews add constraint reviews_stage_check
  check (stage in ('screening','detailed','detailed_review','bdd','ic','psc','term_sheet','dd','ssha','funded'));
alter table public.reviews alter column stage set default 'screening';

-- ---------------------------------------------------------------------
-- Submit (stage 1): validates the basic application and opens it at screening
-- ---------------------------------------------------------------------
create or replace function public.submit_application(p_id uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  a       public.applications;
  errs    text[] := '{}';
  n_f     integer; total numeric; scst numeric; n_ctrl integer;
  no      text;
begin
  select * into a from public.applications where id = p_id for update;
  if not found or a.applicant_id is distinct from auth.uid() then
    raise exception 'Application not found';
  end if;
  if a.status <> 'draft' then
    raise exception 'This application has already been submitted';
  end if;

  if coalesce(trim(a.applicant_name),'') = ''  then errs := array_append(errs, 'name of the applicant'); end if;
  if coalesce(trim(a.mobile),'') = ''          then errs := array_append(errs, 'mobile number'); end if;
  if coalesce(trim(a.legal_name),'') = ''      then errs := array_append(errs, 'startup legal name'); end if;
  if coalesce(trim(a.entity_type),'') = ''     then errs := array_append(errs, 'entity type'); end if;
  if a.incorporation_date is null              then errs := array_append(errs, 'date of incorporation'); end if;
  if coalesce(trim(a.address),'') = ''         then errs := array_append(errs, 'registered address'); end if;
  if coalesce(trim(a.district),'') = ''        then errs := array_append(errs, 'district'); end if;
  if coalesce(a.ask_amount,0) <= 0             then errs := array_append(errs, 'funding amount requested'); end if;
  if coalesce(trim(a.control_details),'') = '' then errs := array_append(errs, 'how management control is held'); end if;
  if not (a.declare_control and a.declare_accurate and a.declare_no_duplicate
          and a.consent_processing and a.consent_sharing) then
    errs := array_append(errs, 'all declarations and consents');
  end if;

  select count(*),
         coalesce(sum(equity_pct),0),
         coalesce(sum(equity_pct) filter (where community in ('SC','ST')),0),
         count(*) filter (where community in ('SC','ST') and has_control)
    into n_f, total, scst, n_ctrl
    from public.founders where application_id = p_id;

  if n_f = 0 then errs := array_append(errs, 'at least one founder'); end if;
  if exists (select 1 from public.founders where application_id = p_id
             and (coalesce(trim(full_name),'') = '' or community is null or equity_pct is null)) then
    errs := array_append(errs, 'name, community and shareholding for every founder');
  end if;
  if total > 100 then
    errs := array_append(errs, format('founder shareholding adds up to %s%%, which is more than 100%%', total));
  end if;
  if scst <= 51 then
    errs := array_append(errs, format('SC/ST founders must together hold more than 51%% of equity (currently %s%%)', scst));
  end if;
  if n_ctrl = 0 then
    errs := array_append(errs, 'at least one SC/ST founder holding operational and management control');
  end if;
  if exists (select 1 from public.founders where application_id = p_id and cert_path is null) then
    errs := array_append(errs, 'community certificate for every founder');
  end if;
  if not exists (select 1 from public.documents where application_id = p_id and kind = 'pitch_deck' and not uploaded_by_staff) then
    errs := array_append(errs, 'pitch deck');
  end if;
  if not exists (select 1 from public.documents where application_id = p_id and kind = 'incorporation' and not uploaded_by_staff) then
    errs := array_append(errs, 'certificate of incorporation or business registration');
  end if;

  if array_length(errs, 1) > 0 then
    raise exception 'Please complete: %', array_to_string(errs, '; ') using errcode = 'P0001';
  end if;

  perform set_config('scst.allow_status', 'on', true);
  no := 'SCST-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-' || lpad(nextval('public.app_no_seq')::text, 4, '0');
  update public.applications set status = 'submitted', app_no = no, submitted_at = now() where id = p_id;
  perform set_config('scst.allow_status', '', true);

  insert into public.reviews (application_id, stage, updated_by) values (p_id, 'screening', null) on conflict do nothing;
  insert into public.activity (application_id, actor, actor_label, text)
    values (p_id, auth.uid(), 'Applicant', 'Initial application submitted as ' || no);
  return no;
end $$;
revoke execute on function public.submit_application(uuid) from public, anon;
grant execute on function public.submit_application(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- Screening decision (staff only). Select -> detailed application stage;
-- reject -> closed, with a note that is sent to the applicant.
-- ---------------------------------------------------------------------
create or replace function public.screen_application(p_id uuid, p_decision text, p_note text, p_checks jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare r public.reviews; note text := nullif(trim(coalesce(p_note,'')), '');
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if p_decision not in ('selected','rejected') then raise exception 'Invalid decision'; end if;
  select * into r from public.reviews where application_id = p_id for update;
  if not found then raise exception 'Application not found'; end if;
  if r.stage <> 'screening' or r.status <> 'active' then raise exception 'This application is not at screening'; end if;
  if p_decision = 'rejected' and note is null then raise exception 'A note for the applicant is required when rejecting'; end if;

  perform set_config('scst.allow_status', 'on', true);
  update public.applications
     set screening_result = p_decision, screening_note = note, screened_at = now(), screened_by = auth.uid()
   where id = p_id;
  perform set_config('scst.allow_status', '', true);

  if p_decision = 'selected' then
    update public.reviews
       set stage = 'detailed', stage_since = now(),
           data = data || jsonb_build_object('screening', coalesce(p_checks,'{}'::jsonb) || jsonb_build_object('outcome','selected','at',now(),'by',auth.uid()))
     where application_id = p_id;
  else
    update public.reviews
       set status = 'rejected', closed_reason = note, closed_at_step = 'screening', closed_at = now(),
           data = data || jsonb_build_object('screening', coalesce(p_checks,'{}'::jsonb) || jsonb_build_object('outcome','rejected','at',now(),'by',auth.uid()))
     where application_id = p_id;
  end if;

  insert into public.activity (application_id, actor, actor_label, text)
    values (p_id, auth.uid(), 'StartupTN',
            case when p_decision = 'selected' then 'Screening: selected for the detailed application'
                 else 'Screening: rejected. ' || note end);
end $$;
revoke all on function public.screen_application(uuid, text, text, jsonb) from public, anon;
grant execute on function public.screen_application(uuid, text, text, jsonb) to authenticated;

-- ---------------------------------------------------------------------
-- Email log. Only the edge function (service role) writes to it.
-- ---------------------------------------------------------------------
create table if not exists public.notifications (
  id             bigint generated always as identity primary key,
  application_id uuid not null references public.applications(id) on delete cascade,
  kind           text not null,
  to_email       text not null,
  subject        text,
  sent_by        uuid,
  sent_at        timestamptz not null default now()
);
create index if not exists notifications_app_idx on public.notifications(application_id, sent_at desc);
alter table public.notifications enable row level security;
drop policy if exists n_staff_read on public.notifications;
drop policy if exists n_owner_read on public.notifications;
create policy n_staff_read on public.notifications for select to authenticated using (private.is_staff());
create policy n_owner_read on public.notifications for select to authenticated using (private.is_own_app(application_id));
revoke all on public.notifications from anon;
revoke insert, update, delete, truncate on public.notifications from authenticated;
