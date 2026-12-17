-- =====================================================================
-- TN SC/ST Startup Fund — application portal + review pipeline
-- Run once in the Supabase SQL editor (Project → SQL Editor → New query).
-- Safe to re-run: objects are created only if missing, policies replaced.
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- Staff (StartupTN fund team). Add rows here to give someone access to
-- the review pipeline. See README → "Add staff".
-- ---------------------------------------------------------------------
create table if not exists public.staff (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  email      text not null,
  full_name  text,
  role       text not null default 'reviewer' check (role in ('reviewer','admin')),
  created_at timestamptz not null default now()
);

create or replace function public.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid());
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and role = 'admin');
$$;

-- ---------------------------------------------------------------------
-- Applications (filled in by the startup)
-- ---------------------------------------------------------------------
create sequence if not exists public.app_no_seq;

create table if not exists public.applications (
  id                 uuid primary key default gen_random_uuid(),
  applicant_id       uuid not null unique default auth.uid() references auth.users(id) on delete cascade,
  applicant_email    text,
  status             text not null default 'draft' check (status in ('draft','submitted')),
  app_no             text unique,
  submitted_at       timestamptz,

  -- 1. Startup
  legal_name         text,
  brand_name         text,
  entity_type        text,
  cin                text,
  incorporation_date date,
  address            text,
  district           text,
  pincode            text,
  dpiit_no           text,
  startuptn_id       text,
  gstin              text,
  sector             text,
  website            text,
  stage              text check (stage is null or stage in ('idea','prototype','early','growth')),

  -- 4. Business
  problem            text,
  solution           text,
  business_model     text,
  revenue_model      text,
  target_customers   text,
  competitors        text,
  usp                text,
  scalability        text,
  traction           text,

  -- 5. Financials
  revenue_history    jsonb not null default '[]'::jsonb,   -- [{fy, revenue}]
  monthly_revenue    numeric,
  funds_raised       jsonb not null default '[]'::jsonb,   -- [{source, amount, instrument, year}]
  existing_loans     text,

  -- 6. Team
  fulltime_employees integer check (fulltime_employees is null or fulltime_employees >= 0),
  key_team           text,

  -- 7. Funding ask
  ask_amount         numeric check (ask_amount is null or ask_amount >= 0),
  utilisation        jsonb not null default '[]'::jsonb,   -- [{head, amount}]
  milestones         jsonb not null default '[]'::jsonb,   -- [{milestone, month}]

  -- 3. Control + 9. Declarations
  control_details        text,
  declare_control        boolean not null default false,
  declare_accurate       boolean not null default false,
  declare_no_duplicate   boolean not null default false,
  consent_processing     boolean not null default false,
  consent_sharing        boolean not null default false,
  consent_at             timestamptz,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- Applicants can never set status, application number or submission time
-- themselves; only submit_application() can (it sets scst.allow_status).
create or replace function public.applications_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if auth.uid() is not null then new.applicant_id := auth.uid(); end if;
    new.status := 'draft'; new.app_no := null; new.submitted_at := null;
  elsif coalesce(current_setting('scst.allow_status', true), '') <> 'on' then
    new.status := old.status; new.app_no := old.app_no;
    new.submitted_at := old.submitted_at; new.applicant_id := old.applicant_id;
  end if;
  if new.consent_processing and new.consent_sharing and new.consent_at is null then
    new.consent_at := now();
  end if;
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists applications_guard on public.applications;
create trigger applications_guard before insert or update on public.applications
  for each row execute function public.applications_guard();

-- ---------------------------------------------------------------------
-- Founders (one row per founder / shareholder-founder)
-- ---------------------------------------------------------------------
create table if not exists public.founders (
  id             uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  position       integer not null default 0,
  full_name      text,
  designation    text,
  email          text,
  phone          text,
  community      text check (community is null or community in ('SC','ST','Other')),
  equity_pct     numeric(5,2) check (equity_pct is null or (equity_pct >= 0 and equity_pct <= 100)),
  has_control    boolean not null default false,   -- holds operational / management control
  background     text,
  linkedin       text,
  cert_path      text,                              -- community certificate in storage
  cert_name      text,
  created_at     timestamptz not null default now()
);
create index if not exists founders_app_idx on public.founders(application_id);

-- ---------------------------------------------------------------------
-- Documents (applicant uploads and staff uploads such as the IM)
-- ---------------------------------------------------------------------
create table if not exists public.documents (
  id               uuid primary key default gen_random_uuid(),
  application_id   uuid not null references public.applications(id) on delete cascade,
  kind             text not null,
  uploaded_by_staff boolean not null default false,
  path             text not null,
  file_name        text,
  size_bytes       bigint,
  uploaded_by      uuid default auth.uid(),
  uploaded_at      timestamptz not null default now()
);
create index if not exists documents_app_idx on public.documents(application_id);

-- ---------------------------------------------------------------------
-- Review pipeline (StartupTN only — applicants never see these tables)
-- ---------------------------------------------------------------------
create table if not exists public.reviews (
  application_id uuid primary key references public.applications(id) on delete cascade,
  stage          text not null default 'validation'
                 check (stage in ('validation','pitch','bdd','ic','psc','term_sheet','dd','ssha','funded')),
  status         text not null default 'active'
                 check (status in ('active','rejected','msme','declined','funded')),
  stage_since    timestamptz not null default now(),
  data           jsonb not null default '{}'::jsonb,
  closed_reason  text,
  closed_at_step text,
  closed_at      timestamptz,
  updated_at     timestamptz not null default now(),
  updated_by     uuid default auth.uid()
);

create table if not exists public.activity (
  id             bigserial primary key,
  application_id uuid not null references public.applications(id) on delete cascade,
  at             timestamptz not null default now(),
  actor          uuid default auth.uid(),
  actor_label    text,
  text           text not null
);
create index if not exists activity_app_idx on public.activity(application_id, at desc);

-- ---------------------------------------------------------------------
-- Submit: validates the application server-side, assigns the number,
-- and opens it in the review pipeline at Phase 1 validation.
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

  if coalesce(trim(a.legal_name),'') = ''      then errs := array_append(errs, 'startup legal name'); end if;
  if coalesce(trim(a.entity_type),'') = ''     then errs := array_append(errs, 'entity type'); end if;
  if a.incorporation_date is null              then errs := array_append(errs, 'date of incorporation'); end if;
  if coalesce(trim(a.address),'') = ''         then errs := array_append(errs, 'registered address'); end if;
  if coalesce(trim(a.district),'') = ''        then errs := array_append(errs, 'district'); end if;
  if coalesce(trim(a.sector),'') = ''          then errs := array_append(errs, 'sector'); end if;
  if a.stage is null                           then errs := array_append(errs, 'stage of the startup'); end if;
  if coalesce(trim(a.problem),'') = ''         then errs := array_append(errs, 'problem'); end if;
  if coalesce(trim(a.solution),'') = ''        then errs := array_append(errs, 'solution'); end if;
  if coalesce(trim(a.business_model),'') = ''  then errs := array_append(errs, 'business model'); end if;
  if coalesce(trim(a.revenue_model),'') = ''   then errs := array_append(errs, 'revenue model'); end if;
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
  if not exists (select 1 from public.documents where application_id = p_id and kind = 'financials' and not uploaded_by_staff) then
    errs := array_append(errs, 'financial statements');
  end if;
  if not exists (select 1 from public.documents where application_id = p_id and kind = 'cap_table' and not uploaded_by_staff) then
    errs := array_append(errs, 'shareholding pattern / cap table');
  end if;

  if array_length(errs, 1) > 0 then
    raise exception 'Please complete: %', array_to_string(errs, '; ') using errcode = 'P0001';
  end if;

  perform set_config('scst.allow_status', 'on', true);
  no := 'SCST-' || to_char(now() at time zone 'Asia/Kolkata', 'YYYY') || '-' || lpad(nextval('public.app_no_seq')::text, 4, '0');
  update public.applications set status = 'submitted', app_no = no, submitted_at = now() where id = p_id;
  perform set_config('scst.allow_status', '', true);

  insert into public.reviews (application_id, updated_by) values (p_id, null) on conflict do nothing;
  insert into public.activity (application_id, actor, actor_label, text)
    values (p_id, auth.uid(), 'Applicant', 'Application submitted as ' || no);
  return no;
end $$;

revoke all on function public.submit_application(uuid) from public, anon;
grant execute on function public.submit_application(uuid) to authenticated;
revoke all on sequence public.app_no_seq from anon, authenticated;

-- ---------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------
alter table public.staff        enable row level security;
alter table public.applications enable row level security;
alter table public.founders     enable row level security;
alter table public.documents    enable row level security;
alter table public.reviews      enable row level security;
alter table public.activity     enable row level security;

-- staff: team members see the team list (for names in the activity log)
drop policy if exists staff_read on public.staff;
create policy staff_read on public.staff for select to authenticated using (public.is_staff());

-- applications
drop policy if exists app_owner_read   on public.applications;
drop policy if exists app_owner_insert on public.applications;
drop policy if exists app_owner_update on public.applications;
drop policy if exists app_staff_read   on public.applications;
create policy app_owner_read   on public.applications for select to authenticated using (applicant_id = auth.uid());
create policy app_owner_insert on public.applications for insert to authenticated with check (applicant_id = auth.uid());
create policy app_owner_update on public.applications for update to authenticated
  using (applicant_id = auth.uid() and status = 'draft') with check (applicant_id = auth.uid());
create policy app_staff_read   on public.applications for select to authenticated using (public.is_staff());

-- helper: is this application the caller's own draft?
create or replace function public.is_own_draft(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.applications where id = p_app and applicant_id = auth.uid() and status = 'draft');
$$;
create or replace function public.is_own_app(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.applications where id = p_app and applicant_id = auth.uid());
$$;

-- founders
drop policy if exists f_owner_read  on public.founders;
drop policy if exists f_owner_write on public.founders;
drop policy if exists f_staff_read  on public.founders;
create policy f_owner_read  on public.founders for select to authenticated using (public.is_own_app(application_id));
create policy f_owner_write on public.founders for all to authenticated
  using (public.is_own_draft(application_id)) with check (public.is_own_draft(application_id));
create policy f_staff_read  on public.founders for select to authenticated using (public.is_staff());

-- documents
drop policy if exists d_owner_read   on public.documents;
drop policy if exists d_owner_insert on public.documents;
drop policy if exists d_owner_delete on public.documents;
drop policy if exists d_staff_read   on public.documents;
drop policy if exists d_staff_insert on public.documents;
drop policy if exists d_admin_delete on public.documents;
create policy d_owner_read   on public.documents for select to authenticated
  using (public.is_own_app(application_id) and not uploaded_by_staff);
create policy d_owner_insert on public.documents for insert to authenticated
  with check (public.is_own_draft(application_id) and not uploaded_by_staff and split_part(path, '/', 1) = auth.uid()::text);
create policy d_owner_delete on public.documents for delete to authenticated
  using (public.is_own_draft(application_id) and not uploaded_by_staff);
create policy d_staff_read   on public.documents for select to authenticated using (public.is_staff());
create policy d_staff_insert on public.documents for insert to authenticated
  with check (public.is_staff() and uploaded_by_staff and split_part(path, '/', 1) = 'staff');
create policy d_admin_delete on public.documents for delete to authenticated using (public.is_admin() and uploaded_by_staff);

-- reviews + activity: staff only
drop policy if exists r_staff_read   on public.reviews;
drop policy if exists r_staff_update on public.reviews;
create policy r_staff_read   on public.reviews for select to authenticated using (public.is_staff());
create policy r_staff_update on public.reviews for update to authenticated using (public.is_staff()) with check (public.is_staff());

drop policy if exists a_staff_read   on public.activity;
drop policy if exists a_staff_insert on public.activity;
create policy a_staff_read   on public.activity for select to authenticated using (public.is_staff());
create policy a_staff_insert on public.activity for insert to authenticated
  with check (public.is_staff() and actor = auth.uid());

-- keep reviews.updated_at / updated_by current
create or replace function public.reviews_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := coalesce(auth.uid(), new.updated_by); return new; end $$;
drop trigger if exists reviews_touch on public.reviews;
create trigger reviews_touch before update on public.reviews for each row execute function public.reviews_touch();

-- ---------------------------------------------------------------------
-- Storage: one private bucket. Applicants write under <their user id>/,
-- staff write under staff/. Nothing is public; files open via signed URLs.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('application-docs', 'application-docs', false, 20971520,
        array['application/pdf','image/jpeg','image/png'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "scst applicant upload" on storage.objects;
drop policy if exists "scst applicant read"   on storage.objects;
drop policy if exists "scst applicant delete" on storage.objects;
drop policy if exists "scst staff read"       on storage.objects;
drop policy if exists "scst staff upload"     on storage.objects;

create policy "scst applicant upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs'
              and (storage.foldername(name))[1] = auth.uid()::text
              and exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft'));
create policy "scst applicant read" on storage.objects for select to authenticated
  using (bucket_id = 'application-docs' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "scst applicant delete" on storage.objects for delete to authenticated
  using (bucket_id = 'application-docs' and (storage.foldername(name))[1] = auth.uid()::text
         and exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft'));
create policy "scst staff read" on storage.objects for select to authenticated
  using (bucket_id = 'application-docs' and public.is_staff());
create policy "scst staff upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs' and (storage.foldername(name))[1] = 'staff' and public.is_staff());

-- =====================================================================
-- Hardening (applied to the live project as migration scst_fund_harden_helpers)
-- Moves policy helpers to a private schema and closes API-exposed functions.
-- =====================================================================
create schema if not exists private;
grant usage on schema private to authenticated;

create or replace function private.is_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid());
$$;
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and role = 'admin');
$$;
create or replace function private.is_own_draft(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.applications where id = p_app and applicant_id = auth.uid() and status = 'draft');
$$;
create or replace function private.is_own_app(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.applications where id = p_app and applicant_id = auth.uid());
$$;
revoke all on function private.is_staff(), private.is_admin(), private.is_own_draft(uuid), private.is_own_app(uuid) from public, anon;
grant execute on function private.is_staff(), private.is_admin(), private.is_own_draft(uuid), private.is_own_app(uuid) to authenticated;

drop policy if exists staff_read on public.staff;
create policy staff_read on public.staff for select to authenticated using (private.is_staff());

drop policy if exists app_staff_read on public.applications;
create policy app_staff_read on public.applications for select to authenticated using (private.is_staff());

drop policy if exists f_owner_read  on public.founders;
drop policy if exists f_owner_write on public.founders;
drop policy if exists f_staff_read  on public.founders;
create policy f_owner_read  on public.founders for select to authenticated using (private.is_own_app(application_id));
create policy f_owner_write on public.founders for all to authenticated
  using (private.is_own_draft(application_id)) with check (private.is_own_draft(application_id));
create policy f_staff_read  on public.founders for select to authenticated using (private.is_staff());

drop policy if exists d_owner_read   on public.documents;
drop policy if exists d_owner_insert on public.documents;
drop policy if exists d_owner_delete on public.documents;
drop policy if exists d_staff_read   on public.documents;
drop policy if exists d_staff_insert on public.documents;
drop policy if exists d_admin_delete on public.documents;
create policy d_owner_read   on public.documents for select to authenticated
  using (private.is_own_app(application_id) and not uploaded_by_staff);
create policy d_owner_insert on public.documents for insert to authenticated
  with check (private.is_own_draft(application_id) and not uploaded_by_staff and split_part(path, '/', 1) = auth.uid()::text);
create policy d_owner_delete on public.documents for delete to authenticated
  using (private.is_own_draft(application_id) and not uploaded_by_staff);
create policy d_staff_read   on public.documents for select to authenticated using (private.is_staff());
create policy d_staff_insert on public.documents for insert to authenticated
  with check (private.is_staff() and uploaded_by_staff and split_part(path, '/', 1) = 'staff');
create policy d_admin_delete on public.documents for delete to authenticated using (private.is_admin() and uploaded_by_staff);

drop policy if exists r_staff_read   on public.reviews;
drop policy if exists r_staff_update on public.reviews;
create policy r_staff_read   on public.reviews for select to authenticated using (private.is_staff());
create policy r_staff_update on public.reviews for update to authenticated using (private.is_staff()) with check (private.is_staff());

drop policy if exists a_staff_read   on public.activity;
drop policy if exists a_staff_insert on public.activity;
create policy a_staff_read   on public.activity for select to authenticated using (private.is_staff());
create policy a_staff_insert on public.activity for insert to authenticated
  with check (private.is_staff() and actor = auth.uid());

drop policy if exists "scst staff read"   on storage.objects;
drop policy if exists "scst staff upload" on storage.objects;
create policy "scst staff read" on storage.objects for select to authenticated
  using (bucket_id = 'application-docs' and private.is_staff());
create policy "scst staff upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs' and (storage.foldername(name))[1] = 'staff' and private.is_staff());

drop function if exists public.is_staff();
drop function if exists public.is_admin();
drop function if exists public.is_own_draft(uuid);
drop function if exists public.is_own_app(uuid);

alter function public.applications_guard() set search_path = public;
alter function public.reviews_touch() set search_path = public;

revoke all on public.staff, public.applications, public.founders, public.documents, public.reviews, public.activity from anon;
revoke execute on function public.submit_application(uuid) from public, anon;
grant execute on function public.submit_application(uuid) to authenticated;
create table if not exists public.extraction_log (
  id         bigint generated always as identity primary key,
  user_id    uuid not null,
  kind       text not null,
  created_at timestamptz not null default now()
);
create index if not exists extraction_log_user_time on public.extraction_log (user_id, created_at desc);
-- RLS on with no policies: only the edge function (service role) can read or write it.
alter table public.extraction_log enable row level security;
revoke all on public.extraction_log from anon, authenticated;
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
-- =====================================================================
-- Stage 2: detailed application (second level of the form) + audit trail
-- Applied to the live project as migration scst_fund_stage2_detailed_audit.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Detailed application (one row per application, opened for selected startups)
-- ---------------------------------------------------------------------
create table if not exists public.detailed_applications (
  application_id      uuid primary key references public.applications(id) on delete cascade,
  status              text not null default 'draft' check (status in ('draft','submitted')),
  submitted_at        timestamptz,

  -- Founders, product, finances, team
  woman_founder         boolean,
  woman_founder_details text,
  dpiit                 boolean,
  founder_profile       text,
  product_description  text,
  revenue_prev_fy       numeric check (revenue_prev_fy is null or (revenue_prev_fy >= 0 and revenue_prev_fy <= 1e13)),
  expenditure_prev_fy   numeric check (expenditure_prev_fy is null or (expenditure_prev_fy >= 0 and expenditure_prev_fy <= 1e13)),
  emp_male              integer check (emp_male   is null or (emp_male   between 0 and 1000000)),
  emp_female            integer check (emp_female is null or (emp_female between 0 and 1000000)),
  emp_trans             integer check (emp_trans  is null or (emp_trans  between 0 and 1000000)),

  -- Go-to-market
  gtm_strategy          text,
  target_customers      text,
  lead_channels         text,
  customers_total       integer check (customers_total  is null or (customers_total  between 0 and 1000000000)),
  customers_paying      integer check (customers_paying is null or (customers_paying between 0 and 1000000000)),
  customers_other       text,
  market_demand         text,
  acquisition_plan      text,
  customer_feedback     text,

  -- Fund requirement
  initial_investment    numeric check (initial_investment is null or (initial_investment >= 0 and initial_investment <= 1e13)),
  current_stage         text check (current_stage is null or current_stage in ('Idea','Prototype','MVP','Market entry','Early revenue','Growth')),
  funding_required      numeric check (funding_required is null or (funding_required >= 0 and funding_required <= 1e13)),
  milestones            text,
  fund_use              jsonb not null default '[]'::jsonb
                        check (jsonb_typeof(fund_use) = 'array' and jsonb_array_length(fund_use) <= 20),
  govt_support          boolean,
  govt_support_details  text,
  additional_info       text,

  declare_accurate      boolean not null default false,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  constraint detailed_text_len check (
    greatest(
      coalesce(char_length(woman_founder_details),0), coalesce(char_length(founder_profile),0),
      coalesce(char_length(product_description),0),   coalesce(char_length(gtm_strategy),0),
      coalesce(char_length(target_customers),0),      coalesce(char_length(lead_channels),0),
      coalesce(char_length(customers_other),0),       coalesce(char_length(market_demand),0),
      coalesce(char_length(acquisition_plan),0),      coalesce(char_length(customer_feedback),0),
      coalesce(char_length(milestones),0),            coalesce(char_length(govt_support_details),0),
      coalesce(char_length(additional_info),0)
    ) <= 6000)
);

create or replace function public.detailed_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.status := 'draft'; new.submitted_at := null;
  elsif coalesce(current_setting('scst.allow_status', true), '') <> 'on' then
    new.status := old.status; new.submitted_at := old.submitted_at; new.application_id := old.application_id;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists detailed_guard on public.detailed_applications;
create trigger detailed_guard before insert or update on public.detailed_applications
  for each row execute function public.detailed_guard();

create or replace function private.is_own_detailed_draft(p_app uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.detailed_applications d join public.applications a on a.id = d.application_id
                  where d.application_id = p_app and a.applicant_id = auth.uid() and d.status = 'draft');
$$;
create or replace function private.has_open_detailed() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.detailed_applications d join public.applications a on a.id = d.application_id
                  where a.applicant_id = auth.uid() and d.status = 'draft');
$$;
revoke all on function private.is_own_detailed_draft(uuid), private.has_open_detailed() from public, anon;
grant execute on function private.is_own_detailed_draft(uuid), private.has_open_detailed() to authenticated;

alter table public.detailed_applications enable row level security;
drop policy if exists da_owner_read   on public.detailed_applications;
drop policy if exists da_owner_update on public.detailed_applications;
drop policy if exists da_staff_read   on public.detailed_applications;
create policy da_owner_read   on public.detailed_applications for select to authenticated using (private.is_own_app(application_id));
create policy da_owner_update on public.detailed_applications for update to authenticated
  using (private.is_own_detailed_draft(application_id)) with check (private.is_own_app(application_id));
-- Staff see a detailed application only once the startup has submitted it.
create policy da_staff_read   on public.detailed_applications for select to authenticated
  using (private.is_staff() and status = 'submitted');
revoke all on public.detailed_applications from anon;
revoke insert, delete, truncate on public.detailed_applications from authenticated;

-- The DPIIT certificate can be added or removed while the detailed form is open.
drop policy if exists d_owner_insert on public.documents;
drop policy if exists d_owner_delete on public.documents;
create policy d_owner_insert on public.documents for insert to authenticated
  with check (not uploaded_by_staff and split_part(path, '/', 1) = auth.uid()::text
              and (private.is_own_draft(application_id)
                   or (kind = 'dpiit_certificate' and private.is_own_detailed_draft(application_id))));
create policy d_owner_delete on public.documents for delete to authenticated
  using (not uploaded_by_staff
         and (private.is_own_draft(application_id)
              or (kind = 'dpiit_certificate' and private.is_own_detailed_draft(application_id))));

drop policy if exists "scst applicant upload" on storage.objects;
drop policy if exists "scst applicant delete" on storage.objects;
create policy "scst applicant upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'application-docs'
              and (storage.foldername(name))[1] = auth.uid()::text
              and (exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft')
                   or (name ~ '/dpiit_certificate-[^/]*$' and private.has_open_detailed())));
create policy "scst applicant delete" on storage.objects for delete to authenticated
  using (bucket_id = 'application-docs'
         and (storage.foldername(name))[1] = auth.uid()::text
         and (exists (select 1 from public.applications where applicant_id = auth.uid() and status = 'draft')
              or (name ~ '/dpiit_certificate-[^/]*$' and private.has_open_detailed())));

-- ---------------------------------------------------------------------
-- Open the detailed form (only after the selection email has been sent)
-- ---------------------------------------------------------------------
create or replace function public.open_detailed(p_id uuid) returns public.detailed_applications
language plpgsql security definer set search_path = public as $$
declare a public.applications; r public.reviews; d public.detailed_applications;
begin
  select * into a from public.applications where id = p_id;
  if not found or a.applicant_id is distinct from auth.uid() then raise exception 'Application not found'; end if;
  select * into d from public.detailed_applications where application_id = p_id;
  if found then return d; end if;
  if a.status <> 'submitted' or a.screening_result is distinct from 'selected' then
    raise exception 'The detailed application is not open for this application';
  end if;
  select * into r from public.reviews where application_id = p_id;
  if not found or r.stage <> 'detailed' or r.status <> 'active' then
    raise exception 'The detailed application is not open for this application';
  end if;
  if not exists (select 1 from public.notifications n where n.application_id = p_id and n.kind = 'screening' and n.sent_at >= a.screened_at) then
    raise exception 'The detailed application is not open yet';
  end if;
  insert into public.detailed_applications (application_id, funding_required) values (p_id, a.ask_amount) returning * into d;
  return d;
end $$;
revoke all on function public.open_detailed(uuid) from public, anon;
grant execute on function public.open_detailed(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- Submit the detailed form: validates, locks it and moves the application
-- to "Detailed application review".
-- ---------------------------------------------------------------------
create or replace function public.submit_detailed(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  a public.applications; d public.detailed_applications; r public.reviews;
  errs text[] := '{}'; fu_sum numeric := 0; fu_bad boolean := false; el jsonb;
begin
  select * into a from public.applications where id = p_id;
  if not found or a.applicant_id is distinct from auth.uid() then raise exception 'Application not found'; end if;
  select * into d from public.detailed_applications where application_id = p_id for update;
  if not found then raise exception 'The detailed application has not been opened'; end if;
  if d.status <> 'draft' then raise exception 'The detailed application has already been submitted'; end if;
  select * into r from public.reviews where application_id = p_id for update;
  if not found or r.stage <> 'detailed' or r.status <> 'active' then raise exception 'The detailed application is not open'; end if;

  if d.woman_founder is null then errs := array_append(errs, 'woman founder (yes or no)'); end if;
  if d.woman_founder and coalesce(trim(d.woman_founder_details),'') = '' then errs := array_append(errs, 'name and shareholding of the woman founder'); end if;
  if d.dpiit is null then errs := array_append(errs, 'DPIIT registration (yes or no)'); end if;
  if d.dpiit and not exists (select 1 from public.documents where application_id = p_id and kind = 'dpiit_certificate' and not uploaded_by_staff) then
    errs := array_append(errs, 'DPIIT certificate');
  end if;
  if coalesce(trim(d.founder_profile),'')      = '' then errs := array_append(errs, 'founder profile'); end if;
  if coalesce(trim(d.product_description),'')  = '' then errs := array_append(errs, 'product or service description'); end if;
  if d.revenue_prev_fy     is null then errs := array_append(errs, 'revenue of the previous financial year'); end if;
  if d.expenditure_prev_fy is null then errs := array_append(errs, 'expenditure of the previous financial year'); end if;
  if d.emp_male is null or d.emp_female is null or d.emp_trans is null then errs := array_append(errs, 'number of employees (male, female, transgender)'); end if;
  if coalesce(trim(d.gtm_strategy),'')      = '' then errs := array_append(errs, 'go-to-market strategy'); end if;
  if coalesce(trim(d.target_customers),'')  = '' then errs := array_append(errs, 'target customers'); end if;
  if coalesce(trim(d.lead_channels),'')     = '' then errs := array_append(errs, 'customer acquisition channels'); end if;
  if d.customers_total is null or d.customers_paying is null then errs := array_append(errs, 'number of customers and paying customers');
  elsif d.customers_paying > d.customers_total then errs := array_append(errs, 'paying customers cannot be more than total customers'); end if;
  if coalesce(trim(d.market_demand),'')     = '' then errs := array_append(errs, 'market demand and validation'); end if;
  if coalesce(trim(d.acquisition_plan),'')  = '' then errs := array_append(errs, 'customer acquisition target for the next 18 months'); end if;
  if coalesce(trim(d.customer_feedback),'') = '' then errs := array_append(errs, 'customer feedback'); end if;
  if d.initial_investment is null then errs := array_append(errs, 'initial investment by the founders'); end if;
  if coalesce(d.funding_required,0) <= 0 then errs := array_append(errs, 'total funding required'); end if;
  if d.current_stage is null then errs := array_append(errs, 'current stage of the startup'); end if;
  if coalesce(trim(d.milestones),'') = '' then errs := array_append(errs, 'key milestones'); end if;

  if jsonb_array_length(d.fund_use) = 0 then errs := array_append(errs, 'use of funds');
  else
    for el in select * from jsonb_array_elements(d.fund_use) loop
      if coalesce(trim(el->>'head'),'') = '' or coalesce((el->>'amount')::numeric, 0) <= 0 then fu_bad := true;
      else fu_sum := fu_sum + (el->>'amount')::numeric; end if;
    end loop;
    if fu_bad then errs := array_append(errs, 'a head and an amount for every line of the use of funds');
    elsif coalesce(d.funding_required,0) > 0 and abs(fu_sum - d.funding_required) > 1 then
      errs := array_append(errs, format('use of funds adds up to %s but the funding required is %s', fu_sum, d.funding_required));
    end if;
  end if;

  if d.govt_support is null then errs := array_append(errs, 'earlier government grants or subsidies (yes or no)'); end if;
  if d.govt_support and coalesce(trim(d.govt_support_details),'') = '' then errs := array_append(errs, 'details of earlier government support'); end if;
  if coalesce(trim(d.additional_info),'') = '' then errs := array_append(errs, 'additional information (write None if there is nothing to add)'); end if;
  if not d.declare_accurate then errs := array_append(errs, 'final declaration'); end if;

  if array_length(errs, 1) > 0 then
    raise exception 'Please complete: %', array_to_string(errs, '; ') using errcode = 'P0001';
  end if;

  perform set_config('scst.allow_status', 'on', true);
  update public.detailed_applications set status = 'submitted', submitted_at = now() where application_id = p_id;
  perform set_config('scst.allow_status', '', true);

  perform set_config('scst.audit_quiet', 'on', true);
  update public.reviews
     set stage = 'detailed_review', stage_since = now(),
         data = data || jsonb_build_object('detailed', jsonb_build_object('submittedAt', now()))
   where application_id = p_id;
  perform set_config('scst.audit_quiet', '', true);

  insert into public.activity (application_id, actor, actor_label, text)
    values (p_id, auth.uid(), 'Applicant', 'Detailed application submitted');
end $$;
revoke all on function public.submit_detailed(uuid) from public, anon;
grant execute on function public.submit_detailed(uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 2. Audit trail (admins only; written by the database, never by the browser)
-- ---------------------------------------------------------------------
create table if not exists public.audit_log (
  id             bigint generated always as identity primary key,
  at             timestamptz not null default now(),
  actor_id       uuid,
  actor_name     text,
  actor_email    text,
  actor_role     text not null default 'system' check (actor_role in ('admin','reviewer','applicant','system')),
  action         text not null,
  summary        text not null,
  application_id uuid,           -- no foreign key: history must outlive a deleted application
  app_no         text,
  startup        text,
  details        jsonb not null default '{}'::jsonb
);
create index if not exists audit_at_idx     on public.audit_log(at desc);
create index if not exists audit_app_idx    on public.audit_log(application_id, at desc);
create index if not exists audit_actor_idx  on public.audit_log(actor_id, at desc);
create index if not exists audit_action_idx on public.audit_log(action);

alter table public.audit_log enable row level security;
drop policy if exists audit_admin_read on public.audit_log;
create policy audit_admin_read on public.audit_log for select to authenticated using (private.is_admin());
revoke all on public.audit_log from anon, authenticated;
grant select on public.audit_log to authenticated;

-- Entries can never be changed or removed (set scst.audit_maint = 'on' for a deliberate clean-up).
create or replace function private.audit_immutable() returns trigger
language plpgsql set search_path = public as $$
begin
  if coalesce(current_setting('scst.audit_maint', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;
  raise exception 'The audit trail cannot be changed';
end $$;
drop trigger if exists audit_immutable on public.audit_log;
create trigger audit_immutable before update or delete on public.audit_log
  for each row execute function private.audit_immutable();
drop trigger if exists audit_no_truncate on public.audit_log;
create trigger audit_no_truncate before truncate on public.audit_log
  for each statement execute function private.audit_immutable();

create or replace function private.stage_label(s text) returns text
language sql immutable as $$
  select case s
    when 'screening' then 'Screening' when 'detailed' then 'Detailed application' when 'detailed_review' then 'Detailed review'
    when 'bdd' then 'BDD' when 'ic' then 'IC' when 'psc' then 'PSC' when 'term_sheet' then 'Term sheet'
    when 'dd' then 'LDD & FDD' when 'ssha' then 'SSHA' when 'funded' then 'Fund release' else coalesce(s,'') end;
$$;

-- Writes one entry. p_actor null means no signed-in user (service role or SQL editor).
create or replace function private.audit_event(p_action text, p_summary text, p_app uuid, p_actor uuid, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare s public.staff; ap public.applications; v_role text := 'system'; v_name text := 'System (no signed-in user)'; v_email text;
begin
  if p_app is not null then select * into ap from public.applications where id = p_app; end if;
  if p_actor is not null then
    select * into s from public.staff where user_id = p_actor;
    if found then
      v_role := s.role; v_name := coalesce(nullif(s.full_name,''), s.email); v_email := s.email;
    else
      select u.email into v_email from auth.users u where u.id = p_actor;
      if ap.id is not null and ap.applicant_id = p_actor then
        v_role := 'applicant'; v_name := coalesce(nullif(ap.applicant_name,''), 'Applicant');
      else
        v_role := 'system'; v_name := 'Unknown user';
      end if;
    end if;
  end if;
  insert into public.audit_log (actor_id, actor_name, actor_email, actor_role, action, summary, application_id, app_no, startup, details)
  values (p_actor, v_name, v_email, v_role, p_action, left(p_summary, 600), p_app, ap.app_no, ap.legal_name, coalesce(p_details, '{}'::jsonb));
end $$;

create or replace function private.flatten_json(j jsonb, pre text) returns jsonb
language plpgsql immutable as $$
declare k text; v jsonb; o jsonb := '{}'::jsonb;
begin
  if j is null or jsonb_typeof(j) <> 'object' then return o; end if;
  for k, v in select key, value from jsonb_each(j) loop
    if jsonb_typeof(v) = 'object' then o := o || private.flatten_json(v, pre || k || '.');
    else o := o || jsonb_build_object(pre || k, v); end if;
  end loop;
  return o;
end $$;

-- applications: submission and screening decisions
create or replace function private.audit_applications() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.status = 'draft' and new.status = 'submitted' then
    perform private.audit_event('application.submitted', 'Initial application submitted (' || new.app_no || ')', new.id, new.applicant_id, jsonb_build_object('fy', new.fy));
  end if;
  if new.screening_result is distinct from old.screening_result and new.screening_result is not null then
    perform private.audit_event('screening.' || new.screening_result,
      case when new.screening_result = 'selected' then 'Screening: selected for the detailed application' else 'Screening: rejected' end,
      new.id, new.screened_by, jsonb_build_object('note', new.screening_note));
  end if;
  return null;
end $$;
drop trigger if exists audit_applications on public.applications;
create trigger audit_applications after update on public.applications for each row execute function private.audit_applications();

-- detailed form submitted
create or replace function private.audit_detailed() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.status = 'draft' and new.status = 'submitted' then
    perform private.audit_event('detailed.submitted', 'Detailed application submitted', new.application_id, auth.uid(), '{}'::jsonb);
  end if;
  return null;
end $$;
drop trigger if exists audit_detailed on public.detailed_applications;
create trigger audit_detailed after update on public.detailed_applications for each row execute function private.audit_detailed();

-- reviews: stage moves, closing and reopening, edits to the step records
create or replace function private.audit_reviews() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  quiet boolean := coalesce(current_setting('scst.audit_quiet', true), '') = 'on';
  moved boolean := new.stage is distinct from old.stage;
  closed_chg boolean := new.status is distinct from old.status;
  fo jsonb; fn jsonb; k text; ch jsonb := '[]'::jsonb; names text[] := '{}'; n int;
begin
  if not quiet then
    if closed_chg and new.status <> 'active' then
      perform private.audit_event('application.closed',
        'Closed as ' || new.status || ' at ' || private.stage_label(coalesce(new.closed_at_step, new.stage)) || coalesce(': ' || nullif(new.closed_reason,''), ''),
        new.application_id, auth.uid(), jsonb_build_object('status', new.status, 'reason', new.closed_reason, 'step', new.closed_at_step));
    elsif closed_chg and old.status <> 'active' and new.status = 'active' then
      perform private.audit_event('application.reopened', 'Reopened at ' || private.stage_label(new.stage), new.application_id, auth.uid(),
        jsonb_build_object('from_status', old.status, 'stage', new.stage));
    elsif moved then
      perform private.audit_event('stage.moved', 'Moved from ' || private.stage_label(old.stage) || ' to ' || private.stage_label(new.stage),
        new.application_id, auth.uid(), jsonb_build_object('from', old.stage, 'to', new.stage));
    end if;

    if new.data is distinct from old.data then
      fo := private.flatten_json(old.data, ''); fn := private.flatten_json(new.data, '');
      for k in select key from (select jsonb_object_keys(fo) as key union select jsonb_object_keys(fn)) x order by 1 loop
        continue when k ~ '\.(at|by)$';
        continue when (moved or closed_chg) and k ~ '\.(decision|response|outcome)$';
        if fo->k is distinct from fn->k then
          ch := ch || jsonb_build_array(jsonb_build_object('field', k, 'from', left(coalesce(fo->>k, ''), 300), 'to', left(coalesce(fn->>k, ''), 300)));
          names := array_append(names, k);
        end if;
      end loop;
      n := coalesce(array_length(names, 1), 0);
      if n > 0 then
        perform private.audit_event('record.edited',
          'Edited ' || array_to_string(names[1:5], ', ') || case when n > 5 then ' and ' || (n - 5) || ' more' else '' end,
          new.application_id, auth.uid(), jsonb_build_object('changes', ch));
      end if;
    end if;
  end if;
  return null;
end $$;
drop trigger if exists audit_reviews on public.reviews;
create trigger audit_reviews after update on public.reviews for each row execute function private.audit_reviews();

-- fund-team access: who was added, changed or removed
create or replace function private.audit_staff() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    perform private.audit_event('staff.added', 'Added ' || new.email || ' as ' || new.role, null, auth.uid(), jsonb_build_object('email', new.email, 'role', new.role));
  elsif tg_op = 'UPDATE' then
    if new.role is distinct from old.role then
      perform private.audit_event('staff.role_changed', new.email || ': ' || old.role || ' to ' || new.role, null, auth.uid(), jsonb_build_object('email', new.email, 'from', old.role, 'to', new.role));
    end if;
  else
    perform private.audit_event('staff.removed', 'Removed ' || old.email || ' (' || old.role || ')', null, auth.uid(), jsonb_build_object('email', old.email, 'role', old.role));
  end if;
  return null;
end $$;
drop trigger if exists audit_staff on public.staff;
create trigger audit_staff after insert or update or delete on public.staff for each row execute function private.audit_staff();

-- files the fund team attached or removed
create or replace function private.audit_documents() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' and new.uploaded_by_staff then
    perform private.audit_event('document.attached', 'Attached ' || new.kind || ': ' || coalesce(new.file_name, ''), new.application_id, auth.uid(), jsonb_build_object('kind', new.kind, 'name', new.file_name));
  elsif tg_op = 'DELETE' and old.uploaded_by_staff then
    perform private.audit_event('document.removed', 'Removed ' || old.kind || ': ' || coalesce(old.file_name, ''), old.application_id, auth.uid(), jsonb_build_object('kind', old.kind, 'name', old.file_name));
  end if;
  return null;
end $$;
drop trigger if exists audit_documents on public.documents;
create trigger audit_documents after insert or delete on public.documents for each row execute function private.audit_documents();

-- emails sent to applicants
create or replace function private.audit_notifications() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform private.audit_event('email.sent', 'Email (' || new.kind || ') sent to ' || new.to_email, new.application_id, new.sent_by, jsonb_build_object('kind', new.kind, 'to', new.to_email, 'subject', new.subject));
  return null;
end $$;
drop trigger if exists audit_notifications on public.notifications;
create trigger audit_notifications after insert on public.notifications for each row execute function private.audit_notifications();

revoke all on function private.audit_event(text, text, uuid, uuid, jsonb), private.flatten_json(jsonb, text), private.stage_label(text),
  private.audit_applications(), private.audit_detailed(), private.audit_reviews(), private.audit_staff(), private.audit_documents(),
  private.audit_notifications(), private.audit_immutable() from public, anon, authenticated;

-- The review page records when a fund-team member opens a document (personal data).
create or replace function public.audit_note(p_app uuid, p_action text, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare nm text := left(coalesce(p_details->>'name', ''), 200);
begin
  if not private.is_staff() then raise exception 'Not allowed'; end if;
  if p_action <> 'document.viewed' then raise exception 'Unknown action'; end if;
  perform private.audit_event(p_action, 'Opened ' || coalesce(nullif(nm,''), 'a document'), p_app, auth.uid(),
    jsonb_build_object('name', nm, 'kind', left(coalesce(p_details->>'kind',''), 60)));
end $$;
revoke all on function public.audit_note(uuid, text, jsonb) from public, anon;
grant execute on function public.audit_note(uuid, text, jsonb) to authenticated;

-- Team overview for the audit page: last sign-in and activity of every fund-team login.
create or replace function public.audit_team()
returns table (user_id uuid, full_name text, email text, role text, last_sign_in_at timestamptz, actions_30d bigint)
language plpgsql security definer set search_path = public as $$
begin
  if not private.is_admin() then raise exception 'Not allowed'; end if;
  return query
    select s.user_id, s.full_name, s.email, s.role, u.last_sign_in_at,
           (select count(*) from public.audit_log l where l.actor_id = s.user_id and l.at > now() - interval '30 days')
      from public.staff s left join auth.users u on u.id = s.user_id
     order by s.role, s.email;
end $$;
revoke all on function public.audit_team() from public, anon;
grant execute on function public.audit_team() to authenticated;

-- ---------------------------------------------------------------------
-- Screening decision: same as stage 1, but the move is not logged twice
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

  perform set_config('scst.audit_quiet', 'on', true);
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
  perform set_config('scst.audit_quiet', '', true);

  insert into public.activity (application_id, actor, actor_label, text)
    values (p_id, auth.uid(), 'StartupTN',
            case when p_decision = 'selected' then 'Screening: selected for the detailed application'
                 else 'Screening: rejected. ' || note end);
end $$;
revoke all on function public.screen_application(uuid, text, text, jsonb) from public, anon;
grant execute on function public.screen_application(uuid, text, text, jsonb) to authenticated;

alter function private.flatten_json(jsonb, text) set search_path = pg_catalog, public;
alter function private.stage_label(text) set search_path = pg_catalog, public;

-- =====================================================================
-- Stage 3: declarations from the Google Form, required registration number,
-- district spellings as in the Google Form.
-- =====================================================================
alter table public.applications
  add column if not exists declare_eligibility  boolean not null default false,
  add column if not exists declare_selection    boolean not null default false,
  add column if not exists declare_location     boolean not null default false,
  add column if not exists declare_legal_entity boolean not null default false,
  add column if not exists declare_terms        boolean not null default false;

update public.applications set district = 'Kanchipuram' where district = 'Kancheepuram';
update public.applications set district = 'Kanyakumari' where district = 'Kanniyakumari';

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
  if coalesce(trim(a.cin),'') = ''             then errs := array_append(errs, 'incorporation or registration number (Udyam number for a proprietorship)'); end if;
  if not (a.declare_control and a.declare_accurate and a.declare_no_duplicate
          and a.declare_eligibility and a.declare_selection and a.declare_location and a.declare_legal_entity and a.declare_terms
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
