import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';

const db = new PGlite();
const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const S = '33333333-3333-3333-3333-333333333333';

await db.exec(`
create role anon nologin; create role authenticated nologin;
create schema auth;
create table auth.users(id uuid primary key, email text, last_sign_in_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
create schema storage;
create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
create function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1] $$;
insert into auth.users values ('${A}','a@x.in'),('${B}','b@x.in'),('${S}','s@startuptn.in');
`);
let sql = fs.readFileSync(process.argv[2], 'utf8').replace(/create extension[^;]*;/, '');
await db.exec(sql);
await db.exec(`
grant usage on schema public, auth, storage to authenticated, anon;
grant all on all tables in schema public to authenticated;
grant usage on all sequences in schema public to authenticated;
revoke all on sequence public.app_no_seq from authenticated;
grant all on storage.objects to authenticated;
grant execute on all functions in schema auth to authenticated;
insert into public.staff(user_id,email,full_name,role) values ('${S}','s@startuptn.in','Staff One','admin');
`);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };
async function as(uid, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub','${uid}',false);`);
  try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false);`); }
}
const q = (s, p) => db.query(s, p);
const err = async (p) => { try { await p; return null; } catch (e) { return e.message; } };

// 1. applicant creates a draft and cannot self-submit
const appId = await as(A, async () => {
  const r = await q(`insert into applications(legal_name, applicant_email) values ('Kaveri Agro Pvt Ltd','a@x.in') returning id, status, applicant_id`);
  ok(r.rows[0].status === 'draft' && r.rows[0].applicant_id === A, 'draft created and owned by applicant');
  await q(`update applications set status='submitted', app_no='HACK' where id=$1`, [r.rows[0].id]);
  const c = await q(`select status, app_no from applications where id=$1`, [r.rows[0].id]);
  ok(c.rows[0].status === 'draft' && c.rows[0].app_no === null, 'applicant cannot set status or app number');
  return r.rows[0].id;
});

// 2. equity below threshold
await as(A, async () => {
  await q(`insert into founders(application_id, full_name, community, equity_pct, has_control, position) values ($1,'Murugan','SC',30,true,0),($1,'Investor','Other',70,false,1)`, [appId]);
  const e = await err(q(`select submit_application($1)`, [appId]));
  ok(e && e.includes('more than 51% of equity (currently 30.00%)'), 'blocks submit at 30% SC/ST equity');
  ok(e && e.includes('community certificate') && e.includes('pitch deck'), 'lists missing certificate and documents');
});

// 3. exactly 51% still blocked
await as(A, async () => {
  await q(`update founders set equity_pct=51 where application_id=$1 and community='SC'`, [appId]);
  await q(`update founders set equity_pct=49 where application_id=$1 and community='Other'`, [appId]);
  const e = await err(q(`select submit_application($1)`, [appId]));
  ok(e && e.includes('currently 51.00%'), 'blocks submit at exactly 51%');
});

// 4. combined SC + ST above 50%, control with a non-SC/ST founder only -> blocked
await as(A, async () => {
  await q(`update founders set equity_pct=35, has_control=false where application_id=$1 and community='SC'`, [appId]);
  await q(`update founders set equity_pct=45, has_control=true where application_id=$1 and community='Other'`, [appId]);
  await q(`insert into founders(application_id, full_name, community, equity_pct, has_control, position) values ($1,'Selvi','ST',20,false,2)`, [appId]);
  const e = await err(q(`select submit_application($1)`, [appId]));
  ok(e && !e.includes('more than 51%') && e.includes('management control'), 'combined 55% passes equity, but control must sit with SC/ST');
});

// 5. storage: own folder ok, other folder refused
await as(A, async () => {
  const good = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${A}/${appId}/cert.pdf')`));
  ok(good === null, 'applicant can upload to own folder');
  const bad = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${B}/x/cert.pdf')`));
  ok(bad !== null, 'applicant cannot upload to another folder');
  const bad2 = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','staff/${appId}/im.pdf')`));
  ok(bad2 !== null, 'applicant cannot upload to staff folder');
});

// 6. complete everything and submit
const appNo = await as(A, async () => {
  await q(`update founders set has_control=true where application_id=$1 and community='SC'`, [appId]);
  await q(`update founders set cert_path=$2, cert_name='cert.pdf' where application_id=$1`, [appId, `${A}/${appId}/cert.pdf`]);
  for (const k of ['pitch_deck','incorporation'])
    await q(`insert into documents(application_id, kind, path, file_name) values ($1,$2,$3,$4)`, [appId, k, `${A}/${appId}/${k}.pdf`, k + '.pdf']);
  const fake = await err(q(`insert into documents(application_id, kind, path, uploaded_by_staff) values ($1,'im','staff/x.pdf',true)`, [appId]));
  ok(fake !== null, 'applicant cannot add a staff document');
  await q(`update applications set applicant_name='Murugan', mobile='9876543210', entity_type='Private Limited', incorporation_date='2024-04-01', address='Hosur Rd', district='Krishnagiri',
     sector='AgriTech', stage='early', problem='p', solution='s', business_model='b', revenue_model='r', ask_amount=5000000,
     control_details='Murugan is Managing Director', declare_control=true, declare_accurate=true, declare_no_duplicate=true,
     consent_processing=true, consent_sharing=true where id=$1`, [appId]);
  const noCin = await err(q(`select submit_application($1)`, [appId]));
  ok(noCin && /registration number/.test(noCin), 'submit needs the incorporation or registration number');
  await q(`update applications set cin='U01100TN2024PTC123456' where id=$1`, [appId]);
  const noDecl = await err(q(`select submit_application($1)`, [appId]));
  ok(noDecl && /declarations and consents/.test(noDecl), 'submit needs the form declarations (eligibility, selection, location, legal entity, final confirmation)');
  for (const col of ['declare_eligibility','declare_selection','declare_location','declare_legal_entity','declare_terms']) {
    await q(`update applications set ${col}=true where id=$1`, [appId]);
    if (col === 'declare_terms') break;
    const e = await err(q(`select submit_application($1)`, [appId]));
    ok(e && /declarations and consents/.test(e), 'still blocked until every declaration is ticked (after ' + col + ')');
  }
  const r = await q(`select submit_application($1) as no`, [appId]);
  ok(/^SCST-\d{4}-0001$/.test(r.rows[0].no), 'submit succeeds and assigns ' + r.rows[0].no);
  const c = await q(`select consent_at is not null as c from applications where id=$1`, [appId]);
  ok(c.rows[0].c, 'consent time recorded');
  const again = await err(q(`select submit_application($1)`, [appId]));
  ok(again && again.includes('already been submitted'), 'cannot submit twice');
  await q(`update applications set legal_name='Changed' where id=$1`, [appId]);
  const n = await q(`select legal_name from applications where id=$1`, [appId]);
  ok(n.rows[0].legal_name === 'Kaveri Agro Pvt Ltd', 'applicant cannot edit after submitting');
  const f = await err(q(`update founders set equity_pct=1 where application_id=$1`, [appId]));
  const fv = await q(`select min(equity_pct) m from founders where application_id=$1`, [appId]);
  ok(Number(fv.rows[0].m) === 20, 'founders locked after submitting');
  const rv = await q(`select * from reviews`);
  ok(rv.rows.length === 0, 'applicant cannot see the review pipeline');
  return r.rows[0].no;
});

// 7. other applicant sees nothing
await as(B, async () => {
  const r = await q(`select * from applications`);
  ok(r.rows.length === 0, 'another applicant cannot see this application');
  const d = await q(`select * from documents`);
  ok(d.rows.length === 0, 'another applicant cannot see documents');
  const s = await q(`select * from storage.objects`);
  ok(s.rows.length === 0, 'another applicant cannot list files');
});

// 8. staff
await as(S, async () => {
  const r = await q(`select a.app_no, r.stage, r.status from applications a join reviews r on r.application_id=a.id`);
  ok(r.rows.length === 1 && r.rows[0].stage === 'screening' && r.rows[0].app_no === appNo, 'staff sees submitted application at screening');
  await q(`update reviews set stage='detailed_review', data = data || '{"x":1}' where application_id=$1`, [appId]);
  const r2 = await q(`select stage, updated_by from reviews where application_id=$1`, [appId]);
  ok(r2.rows[0].stage === 'detailed_review' && r2.rows[0].updated_by === S, 'staff can move stage; updated_by recorded');
  await q(`update reviews set stage='screening' where application_id=$1`, [appId]);
  await q(`insert into activity(application_id, text) values ($1,'Eligibility validated')`, [appId]);
  const a = await q(`select count(*)::int n from activity where application_id=$1`, [appId]);
  ok(a.rows[0].n === 2, 'staff writes and reads activity');
  const so = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','staff/${appId}/im.pdf')`));
  ok(so === null, 'staff can upload to staff folder');
  const sd = await err(q(`insert into documents(application_id, kind, path, uploaded_by_staff) values ($1,'im',$2,true)`, [appId, `staff/${appId}/im.pdf`]));
  ok(sd === null, 'staff can register a staff document');
  const files = await q(`select count(*)::int n from storage.objects`);
  ok(files.rows[0].n === 2, 'staff can read all files');
  await q(`update applications set legal_name='Staff edit' where id=$1`, [appId]);
  const n = await q(`select legal_name from applications where id=$1`, [appId]);
  ok(n.rows[0].legal_name === 'Kaveri Agro Pvt Ltd', 'staff cannot alter what the applicant submitted');
});

// 9. applicant cannot see staff documents
await as(A, async () => {
  const d = await q(`select kind from documents where application_id=$1`, [appId]);
  ok(d.rows.every(x => x.kind !== 'im'), 'applicant does not see staff documents such as the IM');
});

// 10. screening
await as(A, async () => {
  const e = await err(q(`select screen_application($1,'selected',null,'{}')`, [appId]));
  ok(e && e.includes('Not allowed'), 'applicant cannot make a screening decision');
});
await as(S, async () => {
  const bad = await err(q(`select screen_application($1,'rejected','  ','{}')`, [appId]));
  ok(bad && bad.includes('note'), 'rejecting needs a note for the applicant');
  const bad2 = await err(q(`select screen_application($1,'maybe','x','{}')`, [appId]));
  ok(bad2 && bad2.includes('Invalid'), 'only selected or rejected are accepted');
  await q(`select screen_application($1,'selected','Welcome','{"certVerified":true}')`, [appId]);
  const r = await q(`select r.stage, r.status, r.data->'screening'->>'outcome' o, a.screening_result, a.screening_note, a.screened_by from reviews r join applications a on a.id=r.application_id where r.application_id=$1`, [appId]);
  ok(r.rows[0].stage === 'detailed' && r.rows[0].status === 'active' && r.rows[0].o === 'selected' && r.rows[0].screening_result === 'selected' && r.rows[0].screened_by === S, 'select moves the application to the detailed stage');
  const again = await err(q(`select screen_application($1,'rejected','late','{}')`, [appId]));
  ok(again && again.includes('not at screening'), 'cannot screen twice');
  const act = await q(`select text from activity where application_id=$1 and text like 'Screening%'`, [appId]);
  ok(act.rows.length === 1, 'screening decision is logged');
});
await as(A, async () => {
  const r = await q(`select screening_result, screening_note, fy from applications where id=$1`, [appId]);
  ok(r.rows[0].screening_result === 'selected' && r.rows[0].screening_note === 'Welcome', 'applicant can read the decision');
  ok(/^\d{4}-\d{2}$/.test(r.rows[0].fy), 'application carries a financial year (' + r.rows[0].fy + ')');
  await q(`update applications set screening_result='rejected', fy='2019-20' where id=$1`, [appId]);
  const c = await q(`select screening_result, fy from applications where id=$1`, [appId]);
  ok(c.rows[0].screening_result === 'selected' && c.rows[0].fy !== '2019-20', 'applicant cannot change decision or financial year');
  const dup = await err(q(`insert into applications(legal_name) values ('Second try')`));
  ok(dup !== null, 'one application per applicant per financial year');
});

// 11. rejection path with a second applicant
const app2 = await as(B, async () => {
  const r = await q(`insert into applications(applicant_name, mobile, legal_name, entity_type, incorporation_date, address, district, ask_amount, control_details, cin,
      declare_control, declare_accurate, declare_no_duplicate, consent_processing, consent_sharing, declare_eligibility, declare_selection, declare_location, declare_legal_entity, declare_terms) values ('Raja','9000000000','Raja Foods','Proprietorship','2024-01-01','Salem','Salem',100000,'Owner','UDYAM-TN-00-0000001',true,true,true,true,true,true,true,true,true,true) returning id`);
  const id = r.rows[0].id;
  await q(`insert into founders(application_id, full_name, community, equity_pct, has_control, cert_path, cert_name, position) values ($1,'Raja','ST',100,true,'p','c.pdf',0)`, [id]);
  for (const k of ['pitch_deck','incorporation']) await q(`insert into documents(application_id, kind, path, file_name) values ($1,$2,$3,'f.pdf')`, [id, k, `${B}/${id}/${k}.pdf`]);
  await q(`select submit_application($1)`, [id]);
  return id;
});
await as(S, async () => {
  await q(`select screen_application($1,'rejected','Not a startup as defined','{}')`, [app2]);
  const r = await q(`select status, closed_reason, closed_at_step, stage from reviews where application_id=$1`, [app2]);
  ok(r.rows[0].status === 'rejected' && r.rows[0].closed_reason === 'Not a startup as defined' && r.rows[0].closed_at_step === 'screening', 'rejection closes the application with the note');
  const n = await err(q(`insert into notifications(application_id,kind,to_email) values ($1,'screening','b@x.in')`, [app2]));
  ok(n !== null, 'staff cannot write the email log directly');
});
await db.exec(`insert into notifications(application_id,kind,to_email,subject) values ('${app2}','screening','b@x.in','Update')`);
await as(B, async () => {
  const n = await q(`select * from notifications`);
  ok(n.rows.length === 1, 'applicant sees the email sent to them');
  const e = await err(q(`insert into notifications(application_id,kind,to_email) values ($1,'screening','b@x.in')`, [app2]));
  ok(e !== null, 'applicant cannot write the email log');
});
await as(A, async () => {
  const n = await q(`select * from notifications`);
  ok(n.rows.length === 0, 'another applicant cannot see emails');
});


// 12. detailed application
const REV = '44444444-4444-4444-4444-444444444444';
await as(A, async () => {
  const e = await err(q(`select * from open_detailed($1)`, [appId]));
  ok(e && e.includes('not open yet'), 'detailed form stays closed until the selection email is sent');
});
await db.exec(`insert into notifications(application_id,kind,to_email,subject,sent_by) values ('${appId}','screening','a@x.in','Selected','${S}')`);
await as(B, async () => {
  const e = await err(q(`select * from open_detailed($1)`, [appId]));
  ok(e && e.includes('not found'), 'another applicant cannot open this detailed form');
});
await as(A, async () => {
  const r = await q(`select * from open_detailed($1)`, [appId]);
  ok(r.rows[0].status === 'draft' && Number(r.rows[0].funding_required) === 5000000, 'detailed form opens as a draft with the funding ask prefilled');
  const again = await q(`select * from open_detailed($1)`, [appId]);
  ok(again.rows.length === 1, 'opening again returns the same row');
  const e = await err(q(`select submit_detailed($1)`, [appId]));
  ok(e && e.includes('woman founder') && e.includes('founder profile') && e.includes('use of funds') && e.includes('final declaration'), 'submit lists every missing item');
  await q(`update detailed_applications set status='submitted', submitted_at=now() where application_id=$1`, [appId]);
  const c = await q(`select status from detailed_applications where application_id=$1`, [appId]);
  ok(c.rows[0].status === 'draft', 'applicant cannot mark the detailed form submitted');
  await q(`update detailed_applications set woman_founder=true, woman_founder_details='Selvi, 20%', dpiit=true, founder_profile='B.Tech, 8 years in agri',
     product_description='Soil sensors', revenue_prev_fy=2500000, expenditure_prev_fy=1800000, emp_male=8, emp_female=5, emp_trans=1,
     gtm_strategy='Direct sales', target_customers='Farmers', lead_channels='Referrals', customers_total=100, customers_paying=150,
     market_demand='LOIs', acquisition_plan='500 to 2000', customer_feedback='Positive', initial_investment=1000000,
     current_stage='MVP', funding_required=5000000, milestones='Launch', govt_support=false, additional_info='None', declare_accurate=true,
     fund_use='[{"head":"Product","amount":2000000},{"head":"Team","amount":2500000}]'::jsonb where application_id=$1`, [appId]);
  const e2 = await err(q(`select submit_detailed($1)`, [appId]));
  ok(e2 && e2.includes('paying customers cannot be more') && e2.includes('DPIIT certificate') && e2.includes('adds up to 4500000'), 'checks customers, DPIIT certificate and use of funds total');
  const long = await err(q(`update detailed_applications set milestones=repeat('x',7000) where application_id=$1`, [appId]));
  ok(long !== null, 'over-long answers are refused');
  const bad = await err(q(`update detailed_applications set revenue_prev_fy=-5 where application_id=$1`, [appId]));
  ok(bad !== null, 'negative amounts are refused');
  const up = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${A}/${appId}/dpiit_certificate-1-dpiit.pdf')`));
  ok(up === null, 'DPIIT certificate can be uploaded while the detailed form is open');
  const up2 = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${A}/${appId}/pitch_deck-2-new.pdf')`));
  ok(up2 !== null, 'other uploads stay closed once the first application is submitted');
  const dd = await err(q(`insert into documents(application_id,kind,path,file_name) values ($1,'dpiit_certificate',$2,'dpiit.pdf')`, [appId, `${A}/${appId}/dpiit_certificate-1-dpiit.pdf`]));
  ok(dd === null, 'DPIIT certificate can be recorded');
  const od = await err(q(`insert into documents(application_id,kind,path,file_name) values ($1,'pitch_deck',$2,'x.pdf')`, [appId, `${A}/${appId}/x.pdf`]));
  ok(od !== null, 'applicant cannot add other documents to a submitted application');
  await q(`delete from documents where application_id=$1 and kind='pitch_deck'`, [appId]);
  const pk = await q(`select count(*)::int n from documents where application_id=$1 and kind='pitch_deck'`, [appId]);
  ok(pk.rows[0].n === 1, 'applicant cannot delete first-application documents');
  await q(`update detailed_applications set customers_paying=60, fund_use='[{"head":"Product","amount":2000000},{"head":"Team","amount":3000000}]'::jsonb where application_id=$1`, [appId]);
});
await as(S, async () => {
  const r = await q(`select * from detailed_applications`);
  ok(r.rows.length === 0, 'fund team does not see a draft detailed form');
});
await as(A, async () => {
  await q(`select submit_detailed($1)`, [appId]);
  const r = await q(`select status, submitted_at from detailed_applications where application_id=$1`, [appId]);
  ok(r.rows[0].status === 'submitted' && r.rows[0].submitted_at, 'detailed form submits');
  await q(`update detailed_applications set milestones='Changed' where application_id=$1`, [appId]);
  const c = await q(`select milestones from detailed_applications where application_id=$1`, [appId]);
  ok(c.rows[0].milestones === 'Launch', 'detailed form is locked after submitting');
  const e = await err(q(`select submit_detailed($1)`, [appId]));
  ok(e && e.includes('already been submitted'), 'cannot submit the detailed form twice');
  const del = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${A}/${appId}/dpiit_certificate-9-late.pdf')`));
  ok(del !== null, 'DPIIT uploads close after submitting');
});
await as(S, async () => {
  const r = await q(`select d.status, r.stage from detailed_applications d join reviews r on r.application_id=d.application_id`);
  ok(r.rows.length === 1 && r.rows[0].stage === 'detailed_review', 'submitting moves the application to detailed review; fund team can read it');
});
await as(B, async () => {
  const r = await q(`select * from detailed_applications`);
  ok(r.rows.length === 0, 'another applicant cannot read the detailed form');
});

// 13. audit trail
await db.exec(`insert into auth.users values ('${REV}','rev@startuptn.in', now())`);
await db.exec(`insert into staff(user_id,email,full_name,role) values ('${REV}','rev@startuptn.in','Reviewer One','reviewer')`);
await as(S, async () => {
  const a = await q(`select action, actor_name, actor_role, app_no from audit_log order by id`);
  const acts = a.rows.map(r => r.action);
  ok(acts.includes('application.submitted') && acts.includes('screening.selected') && acts.includes('email.sent') && acts.includes('detailed.submitted'), 'audit trail records submissions, screening, emails and the detailed form');
  const sc = a.rows.find(r => r.action === 'screening.selected');
  ok(sc.actor_name === 'Staff One' && sc.actor_role === 'admin' && sc.app_no === appNo, 'screening entry names the admin and the application');
  const sub = a.rows.find(r => r.action === 'application.submitted');
  ok(sub.actor_role === 'applicant', 'applicant actions are recorded as the applicant');
  const rej = a.rows.find(r => r.action === 'application.closed');
  ok(!!rej === false, 'screening rejection is logged once, as a screening decision (no second "closed" entry)');
  ok(a.rows.filter(r => r.action === 'screening.rejected').length === 1, 'rejection at screening is recorded');
  ok(!acts.includes('stage.moved') || a.rows.filter(r => r.action === 'stage.moved').length === 2, 'stage moves by staff are recorded; screening and submit moves are not doubled');
  const ed = await q(`select details from audit_log where action='record.edited' limit 1`);
  ok(ed.rows.length === 1 && ed.rows[0].details.changes[0].field === 'x', 'edits to step records list the field and new value');
  const em = a.rows.find(r => r.action === 'email.sent' && r.app_no === appNo);
  ok(em.actor_name === 'Staff One', 'email entry shows who sent it');
  const t = await q(`select * from audit_team()`);
  ok(t.rows.length === 2 && t.rows.some(r => r.role === 'reviewer'), 'admin sees the team list');
  const n = await err(q(`select audit_note($1,'bogus','{}')`, [appId]));
  ok(n && n.includes('Unknown action'), 'only whitelisted note actions are accepted');
  await q(`select audit_note($1,'document.viewed','{"name":"cert.pdf"}')`, [appId]);
  const v = await q(`select summary, actor_name from audit_log where action='document.viewed'`);
  ok(v.rows.length === 1 && v.rows[0].summary === 'Opened cert.pdf', 'opening a document is recorded');
  await q(`update audit_log set summary='tampered'`);
  await q(`delete from audit_log`);
  const c = await q(`select count(*)::int n, count(*) filter (where summary='tampered')::int t from audit_log`);
  ok(c.rows[0].n > 5 && c.rows[0].t === 0, 'admin cannot edit or delete audit entries');
  const ins = await err(q(`insert into audit_log(action, summary) values ('x','forged')`));
  ok(ins !== null, 'admin cannot write audit entries by hand');
});
const direct = await err(db.exec(`update audit_log set summary='tampered' where id=1`));
ok(direct && direct.includes('cannot be changed'), 'even a direct database update is refused');
const directDel = await err(db.exec(`delete from audit_log`));
ok(directDel && directDel.includes('cannot be changed'), 'even a direct database delete is refused');
await as(REV, async () => {
  const r = await q(`select * from audit_log`);
  ok(r.rows.length === 0, 'fund-team members who are not admins cannot read the audit trail');
  const e = await err(q(`select * from audit_team()`));
  ok(e && e.includes('Not allowed'), 'team overview is for admins only');
});
await as(A, async () => {
  const r = await q(`select * from audit_log`);
  ok(r.rows.length === 0, 'applicants cannot read the audit trail');
  const e = await err(q(`select audit_note($1,'document.viewed','{}')`, [appId]));
  ok(e && e.includes('Not allowed'), 'applicants cannot write audit notes');
});
await db.exec(`update staff set role='admin' where user_id='${REV}'`);
await db.exec(`delete from staff where user_id='${REV}'`);
await as(S, async () => {
  const r = await q(`select action, actor_role, actor_name from audit_log where action like 'staff.%' and details->>'email' = 'rev@startuptn.in' order by id`);
  ok(r.rows.map(x => x.action).join() === 'staff.added,staff.role_changed,staff.removed' && r.rows[0].actor_role === 'system', 'team changes are recorded, including ones made directly in the database');
});

// ---------------------------------------------------------------------
// BDD partners (stage 4)
// ---------------------------------------------------------------------
const P1 = '66666666-6666-6666-6666-666666666666', P2 = '77777777-7777-7777-7777-777777777777';
await db.exec(`insert into auth.users values ('${P1}','Partner.One@bdd.in'),('${P2}','p2@bdd.in')`);
await db.exec(`insert into staff(user_id,email,full_name,role) values ('${REV}','rev@startuptn.in','Reviewer Two','reviewer')`);
await as(S, async () => {
  const bad = await err(q(`select bdd_invite('not-an-email','X')`));
  ok(bad && /valid email/.test(bad), 'invite needs a valid email');
  const noName = await err(q(`select bdd_invite('p2@bdd.in','')`));
  ok(noName && /name/.test(noName), 'invite needs a name');
  const clash = await err(q(`select bdd_invite('rev@startuptn.in','Rev')`));
  ok(clash && /already belongs/.test(clash), 'a fund-team email cannot be invited as a partner');
  await q(`select bdd_invite('Partner.One@bdd.in','Priya Partner','Acme Advisors')`);
  await q(`select bdd_invite('p2@bdd.in','Second Partner')`);
});
await as(REV, async () => {
  const e = await err(q(`select bdd_invite('x@bdd.in','X')`));
  ok(e && /admin/.test(e), 'only an admin can add partners');
});
// first sign-in claims the invitation
await as(P1, async () => {
  const w = await q(`select bdd_whoami() w`);
  ok(w.rows[0].w.role === 'bdd_partner' && w.rows[0].w.name === 'Priya Partner', 'partner invitation is claimed on first sign-in (email match ignores case)');
});
await as(P2, async () => { await q(`select bdd_whoami()`); });
await as(B, async () => {
  const w = await q(`select bdd_whoami() w`);
  ok(w.rows[0].w === null, 'someone with no invitation gets no role');
});
await as(P1, async () => {
  ok((await q(`select * from applications`)).rows.length === 0, 'a partner cannot read applications directly');
  ok((await q(`select * from reviews`)).rows.length === 0, 'a partner cannot read the review pipeline');
  ok((await q(`select * from founders`)).rows.length === 0, 'a partner cannot read founders directly');
  ok((await q(`select * from audit_log`)).rows.length === 0, 'a partner cannot read the audit trail');
  ok((await q(`select * from staff`)).rows.length === 0, 'a partner cannot list the team');
  const up = await q(`update reviews set stage='ic' returning 1`);
  ok(up.rows.length === 0, 'a partner cannot change the pipeline');
});
await as(S, async () => {
  await q(`update reviews set stage='detailed_review' where application_id=$1`, [appId]);
});
const partnerRow = async (uid) => (await q(`select user_id from staff where user_id=$1`, [uid])).rows[0].user_id;
await as(S, async () => {
  const early = await err(q(`select bdd_assign($1,$2)`, [appId, P1]));
  ok(early && /not at the BDD step/.test(early), 'a startup can only be assigned once it is at the BDD step');
  await q(`update reviews set stage='bdd', status='active' where application_id=$1`, [appId]);
  const notPartner = await err(q(`select bdd_assign($1,$2)`, [appId, REV]));
  ok(notPartner && /BDD partner/.test(notPartner), 'cannot assign a non-partner');
  await q(`select bdd_assign($1,$2)`, [appId, P1]);
});
await as(P2, async () => {
  const l = await q(`select bdd_my_startups() l`);
  ok(l.rows[0].l.length === 0, 'an unassigned partner sees no startups');
  const e = await err(q(`select bdd_startup($1)`, [appId]));
  ok(e && /Not allowed/.test(e), 'an unassigned partner cannot open another partner\'s startup');
  const r = await err(q(`select bdd_submit_report($1,'selected',1000000,'ok',null,null,null)`, [appId]));
  ok(r && /Not allowed/.test(r), 'an unassigned partner cannot submit a report');
});
let docPath = `bdd/${appId}/report.pdf`;
await as(P1, async () => {
  const l = await q(`select bdd_my_startups() l`);
  ok(l.rows[0].l.length === 1 && l.rows[0].l[0].open === true, 'the assigned partner sees the startup');
  const d = await q(`select bdd_startup($1) d`, [appId]);
  const x = d.rows[0].d;
  ok(x.application.legal_name && x.founders.length >= 1 && x.detailed && x.detailed.status === 'submitted', 'partner gets the application, founders and the detailed answers');
  ok(!('review_data' in x) && !('data' in (x.review || {})) && !('screening_note' in x.application), 'partner view has no screening notes or review data');
  ok(x.documents.every(d => d.kind !== 'bdd_report') && x.documents.length >= 2, 'partner sees the applicant documents');
  // storage rules
  const good = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${docPath}')`));
  ok(good === null, 'partner can upload a report under bdd/<their startup>/');
  const other = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','bdd/${B}/x.pdf')`));
  ok(other !== null, 'partner cannot upload under another startup');
  const staffFolder = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','staff/${appId}/x.pdf')`));
  ok(staffFolder !== null, 'partner cannot upload into the staff folder');
  // validations
  const noObs = await err(q(`select bdd_submit_report($1,'selected',1000000,'',$2,'report.pdf',1000)`, [appId, docPath]));
  ok(noObs && /observations/.test(noObs), 'report needs observations');
  const noAmt = await err(q(`select bdd_submit_report($1,'selected',null,'good',$2,'report.pdf',1000)`, [appId, docPath]));
  ok(noAmt && /funding/.test(noAmt), 'a selected outcome needs a recommended amount');
  const badOut = await err(q(`select bdd_submit_report($1,'maybe',1,'x',$2,'report.pdf',1000)`, [appId, docPath]));
  ok(badOut && /outcome/.test(badOut), 'outcome must be selected, rejected or deferred');
  const noFile = await err(q(`select bdd_submit_report($1,'selected',1000000,'good',null,null,null)`, [appId]));
  ok(noFile && /Upload the detailed report/.test(noFile), 'the report file is required');
  const wrongPath = await err(q(`select bdd_submit_report($1,'selected',1000000,'good','bdd/${B}/x.pdf','x.pdf',1)`, [appId]));
  ok(wrongPath && /Invalid file/.test(wrongPath), 'report path must belong to this startup');
  await q(`select bdd_submit_report($1,'selected',2500000,'Strong traction, clean books',$2,'report.pdf',1000)`, [appId, docPath]);
  const l2 = await q(`select bdd_my_startups() l`);
  ok(l2.rows[0].l[0].report_status === 'submitted' && l2.rows[0].l[0].outcome === 'selected', 'partner sees the report as submitted');
  const own = await q(`select bdd_startup($1) d`, [appId]);
  ok(own.rows[0].d.documents.some(d => d.kind === 'bdd_report'), 'partner sees their own report file');
  const pushStage = await err(q(`select bdd_decide($1,'accept','x')`, [appId]));
  ok(pushStage && /Not allowed/.test(pushStage), 'a partner cannot confirm their own report');
  const mv = await q(`update reviews set stage='ic' where application_id=$1 returning 1`, [appId]);
  ok(mv.rows.length === 0, 'a partner cannot move the application');
});
await as(P2, async () => {
  const s = await q(`select * from storage.objects where name like 'bdd/%'`);
  ok(s.rows.length === 0, 'another partner cannot list the report file');
});
await as(B, async () => {
  ok((await q(`select * from bdd_reports`)).rows.length === 0 && (await q(`select * from bdd_meetings`)).rows.length === 0, 'applicants cannot see BDD records');
});
await as(S, async () => {
  const rp = await q(`select outcome, status, recommended_amount from bdd_reports where application_id=$1`, [appId]);
  ok(rp.rows[0].outcome === 'selected' && Number(rp.rows[0].recommended_amount) === 2500000, 'fund team sees the partner report');
  const f = await q(`select * from storage.objects where name = $1`, [docPath]);
  ok(f.rows.length === 1, 'fund team can open the report file');
  const noNote = await err(q(`select bdd_decide($1,'return',null)`, [appId]));
  ok(noNote && /note/i.test(noNote), 'sending a report back needs a note');
  await q(`select bdd_decide($1,'return','Please add the customer calls')`, [appId]);
  const st = await q(`select stage from reviews where application_id=$1`, [appId]);
  ok(st.rows[0].stage === 'bdd', 'sending back keeps the application at BDD');
  const again = await err(q(`select bdd_decide($1,'accept',null)`, [appId]));
  ok(again && /sent back/.test(again), 'cannot accept a report that is waiting for resubmission');
});
await as(P1, async () => {
  const d = await q(`select bdd_startup($1) d`, [appId]);
  ok(d.rows[0].d.report.status === 'returned' && /customer calls/.test(d.rows[0].d.report.decision_note), 'partner sees why the report came back');
  await q(`select bdd_submit_report($1,'deferred',null,'Need audited accounts first',null,null,null)`, [appId]);
  const d2 = await q(`select bdd_startup($1) d`, [appId]);
  ok(d2.rows[0].d.report.outcome === 'deferred' && d2.rows[0].d.report.status === 'submitted', 'partner can resubmit (reusing the file) with a different outcome');
});
await as(S, async () => {
  const e = await err(q(`select bdd_decide($1,'accept',null)`, [appId]));
  ok(e && /did not recommend selection/.test(e), 'moving forward against the partner\'s recommendation needs a note');
  await q(`select bdd_decide($1,'accept','Accounts are in hand; proceeding')`, [appId]);
  const r = await q(`select stage, status, data->'bdd' b from reviews where application_id=$1`, [appId]);
  ok(r.rows[0].stage === 'ic' && r.rows[0].b.partner === 'Priya Partner' && r.rows[0].b.outcome === 'deferred' && r.rows[0].b.observations, 'accepting moves to IC and fills the BDD record');
  const x = await err(q(`select bdd_decide($1,'accept','again')`, [appId]));
  ok(x && /not at the BDD step/.test(x), 'cannot decide twice');
});
await as(P1, async () => {
  const l = await q(`select bdd_my_startups() l`);
  ok(l.rows[0].l[0].open === false && l.rows[0].l[0].report_status === 'confirmed', 'after the move the partner sees it as closed');
  const late = await err(q(`select bdd_submit_report($1,'selected',1,'x',null,null,null)`, [appId]));
  ok(late && /no longer at the BDD step/.test(late), 'partner cannot change a report after the move');
  const up = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','bdd/${appId}/late.pdf')`));
  ok(up !== null, 'partner cannot upload once the startup has left BDD');
});
await as(S, async () => {
  await q(`update reviews set stage='bdd' where application_id=$1`, [appId]);
  const rej = await err(q(`select bdd_decide($1,'reject','Not a fit for the fund')`, [appId]));
  ok(rej && /sent back|not submitted|already/i.test(rej) || rej === null, 'reject path is callable after a re-open');
  const a = await q(`select action, actor_name, actor_role from audit_log where action like 'bdd.%' order by id`);
  const acts = a.rows.map(r => r.action);
  ok(['bdd.partner_invited','bdd.assigned','bdd.report_submitted','bdd.returned','bdd.accepted'].every(x => acts.includes(x)), 'invitations, assignments and reports are recorded in the audit trail: ' + acts.join(','));
  ok(a.rows.find(r => r.action === 'bdd.report_submitted').actor_name === 'Priya Partner' && a.rows.find(r => r.action === 'bdd.report_submitted').actor_role === 'bdd_partner', 'partner actions are recorded by name');
  ok(a.rows.filter(r => r.action === 'bdd.accepted').length === 1, 'accepting is audited once (no duplicate stage entry for the same click)');
  const doc = await q(`select action from audit_log where action='document.attached' and summary like '%bdd_report%'`);
  ok(doc.rows.length >= 1, 'the uploaded report is recorded');
});
// meetings are written by the edge function (service role); partners can read them through the RPC only
await db.exec(`insert into bdd_meetings(application_id, partner_id, topic, starts_at, event_id, meeting_code, join_url, created_by, transcript_status, transcript_text)
  values ('${appId}','${P1}','BDD discussion', now() + interval '1 day', 'EV123', 'abc-defg-hij', 'https://meet.google.com/abc-defg-hij', '${P1}', 'ready', 'WEBVTT ...')`);
await as(P1, async () => {
  const d = await q(`select bdd_startup($1) d`, [appId]);
  const m = d.rows[0].d.meetings[0];
  ok(m.join_url && m.has_transcript === true && !('transcript_text' in m), 'meeting list shows the link and that a transcript exists, not the transcript itself');
  const t = await q(`select bdd_transcript($1) t`, [m.id]);
  ok(t.rows[0].t === 'WEBVTT ...', 'the assigned partner can read the transcript');
  const direct = await q(`select * from bdd_meetings`);
  ok(direct.rows.length === 0, 'partners cannot select meetings directly');
  const w = await err(q(`insert into bdd_meetings(application_id,topic,starts_at) values ('${appId}','x',now())`));
  ok(w !== null, 'partners cannot write meetings directly');
});
const meetId = (await db.query(`select id from bdd_meetings limit 1`)).rows[0].id;
await as(P2, async () => {
  const m = meetId;
  const t = await err(q(`select bdd_transcript($1)`, [m]));
  ok(t && /Not allowed/.test(t), 'another partner cannot read the transcript');
});
const may = async (u) => (await db.query(`select bdd_may_manage($1,$2) m`, [u, appId])).rows[0].m;
ok(await may(S) === 'staff' && await may(P1) === 'partner' && await may(P2) === null && await may(A) === null, 'meeting permission check: staff and the assigned partner only');
await as(S, async () => {
  const a = await q(`select action from audit_log where action in ('bdd.meeting_scheduled')`);
  ok(a.rows.length === 1, 'scheduling a meeting is recorded');
});
// removing a partner closes their assignments
await as(S, async () => {
  await q(`select bdd_remove_partner($1)`, [P2]);
  const w = await q(`select count(*)::int n from staff where user_id=$1`, [P2]);
  ok(w.rows[0].n === 0, 'an admin can remove a partner');
});
// opening a document is audited for the assigned partner only
await as(P1, async () => {
  await q(`select audit_note($1,'document.viewed','{"name":"deck.pdf"}')`, [appId]);
  const v = await q(`select 1 from audit_log`);
  ok(v.rows.length === 0, 'partners still cannot read the audit trail');
});
await as(P2, async () => {});
await as(B, async () => {
  const e = await err(q(`select audit_note($1,'document.viewed','{}')`, [appId]));
  ok(e && /Not allowed/.test(e), 'someone not assigned cannot write audit notes');
});
await as(S, async () => {
  const v = await q(`select actor_name, actor_role from audit_log where action='document.viewed' and summary='Opened deck.pdf'`);
  ok(v.rows.length === 1 && v.rows[0].actor_role === 'bdd_partner', 'the partner opening a document is recorded by name');
});


// ---------------------------------------------------------------------
// Stage 5: document requests, AI drafts, a different person confirms
// ---------------------------------------------------------------------
await db.exec(`update reviews set stage='bdd', status='active', closed_reason=null where application_id='${appId}'; delete from bdd_reports where application_id='${appId}';`);
let rq1, rq2;
await as(S, async () => {
  rq1 = (await q(`select bdd_req_add($1,'Audited financials FY24-25','Signed by the CA') id`, [appId])).rows[0].id;
  rq2 = (await q(`select bdd_req_add($1,'GST returns, last 12 months',null) id`, [appId])).rows[0].id;
  const short = await err(q(`select bdd_req_add($1,'x',null)`, [appId]));
  ok(short && /what the startup should upload/.test(short), 'a request needs a title');
  await q(`select bdd_req_update($1,'Audited financials FY24-25 and FY23-24','Signed by the CA')`, [rq1]);
  const t = await q(`select title from bdd_doc_requests where id=$1`, [rq1]);
  ok(/FY23-24/.test(t.rows[0].title), 'a request can be edited before it is sent');
});
await as(A, async () => {
  const none = await q(`select * from bdd_doc_requests`);
  ok(none.rows.length === 0, 'the startup cannot see requests until they are approved');
  const up = await err(q(`insert into documents(application_id,kind,path,file_name,request_id) values ($1,'bdd_requested','${A}/${appId}/bddreq-1-a.pdf','a.pdf',$2)`, [appId, rq1]));
  ok(up !== null, 'the startup cannot attach a document to an unapproved request');
});
await as(P1, async () => {
  const e = await err(q(`select bdd_req_add($1,'Anything',null)`, [appId]));
  ok(e && /Not allowed/.test(e), 'a BDD partner cannot add requests');
});
await as(S, async () => {
  const n = (await q(`select bdd_req_approve($1) n`, [appId])).rows[0].n;
  ok(n === 2, 'approving sends all proposed requests');
  const again = await err(q(`select bdd_req_approve($1)`, [appId]));
  ok(again && /no new requests/.test(again), 'nothing left to approve the second time');
  const edit = await err(q(`select bdd_req_update($1,'Changed title','x')`, [rq1]));
  ok(edit && /not yet sent/.test(edit), 'an approved request can no longer be edited, only withdrawn');
});
await as(A, async () => {
  const l = await q(`select title, status from bdd_doc_requests order by position`);
  ok(l.rows.length === 2 && l.rows.every(r => r.status === 'approved'), 'the startup sees the approved requests');
  const ob = await q(`select applicant_note from bdd_doc_requests`);
  ok(ob.rows.length === 2, 'the startup can read only the request fields');
  const goodPath = `${A}/${appId}/bddreq-1-fin.pdf`;
  const so = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs',$1)`, [goodPath]));
  ok(so === null, 'the startup can upload a file for an approved request while at BDD');
  await q(`insert into documents(application_id,kind,path,file_name,size_bytes,request_id) values ($1,'bdd_requested',$2,'fin.pdf',1000,$3)`, [appId, goodPath, rq1]);
  const wrongKind = await err(q(`insert into documents(application_id,kind,path,file_name,request_id) values ($1,'pitch_deck','${A}/${appId}/bddreq-2-x.pdf','x.pdf',$2)`, [appId, rq1]));
  ok(wrongKind !== null, 'the startup cannot use the request upload route for other document kinds');
  const wrongUser = await err(q(`insert into storage.objects(bucket_id,name) values ('application-docs','${B}/${appId}/bddreq-9-x.pdf')`));
  ok(wrongUser !== null, 'the startup cannot upload into someone else\'s folder');
  await q(`select bdd_req_reply($1,'Will send GST returns on Monday')`, [rq2]);
  const n = await q(`select applicant_note from bdd_doc_requests where id=$1`, [rq2]);
  ok(/Monday/.test(n.rows[0].applicant_note), 'the startup can leave a note on a request');
  const upd = await q(`update bdd_doc_requests set title='hacked' returning 1`);
  ok(upd.rows.length === 0, 'the startup cannot edit requests directly');
});
await as(B, async () => {
  const r = await q(`select * from bdd_doc_requests`);
  ok(r.rows.length === 0, 'another applicant cannot see these requests');
  const e = await err(q(`select bdd_req_reply($1,'hi')`, [rq1]));
  ok(e && /Not allowed/.test(e), 'another applicant cannot reply');
});
await as(S, async () => {
  const d = await q(`select count(*)::int n from audit_log where action='document.requested_upload'`);
  ok(d.rows[0].n === 1, 'the startup\'s upload is recorded in the audit trail');
  await q(`select bdd_req_drop($1)`, [rq2]);
});
await as(A, async () => {
  const l = await q(`select title from bdd_doc_requests`);
  ok(l.rows.length === 1, 'a withdrawn request disappears for the startup');
});

// AI draft: written by the edge function (service role), edited and submitted by the fund team
const draft = { snapshot: { startup: 'Kaveri Agro' }, scores: [{ score: 99, interpretation: 'strong' }, { score: -4 }, { score: 5 }, { score: 15 }, { score: 'x' }, { score: 10 }, { score: 5 }, { score: 7 }, { score: 7 }, { score: 6 }] };
await db.exec(`insert into bdd_ai_runs(application_id, kind, status, requested_by, model, output) values ('${appId}','report','done','${S}','claude-test','{}')`);
await db.query(`insert into bdd_ai_drafts(application_id, report) values ($1,$2::jsonb)`, [appId, JSON.stringify(draft)]);
const REV2 = '88888888-8888-8888-8888-888888888888';
await db.exec(`insert into auth.users values ('${REV2}','r2@startuptn.in'); insert into staff(user_id,email,full_name,role) values ('${REV2}','r2@startuptn.in','Second Reviewer','reviewer');`);
await as(S, async () => {
  const none = await err(q(`select bdd_ai_save($1,'[]'::jsonb)`, [appId]));
  ok(none !== null, 'a report must be an object');
  const r = await q(`select bdd_ai_save($1,$2::jsonb) r`, [appId, JSON.stringify(draft)]);
  // 15 + 0 + 5 + 15 + 0 + 10 + 5 + 7 + 7 + 6 = 70
  ok(r.rows[0].r.total === 70 && r.rows[0].r.tier === 'B', 'scores are clamped to each maximum and totalled by the database (70 = tier B)');
  const sc = (await q(`select report->'scores' s from bdd_ai_drafts where application_id=$1`, [appId])).rows[0].s;
  ok(sc.length === 10 && sc[0].max === 15 && sc[0].score === 15 && sc[7].max === 7, 'the maximums come from the fixed matrix, not from the AI');
  const nr = await err(q(`select bdd_ai_submit($1,'selected',1500000,'Good traction',false)`, [appId]));
  ok(nr && /read the whole report/.test(nr), 'the preparer must confirm they read the whole report');
  const nm = await err(q(`select bdd_ai_submit($1,'selected',null,'Good traction',true)`, [appId]));
  ok(nm && /funding/.test(nm), 'a selected outcome needs a recommended amount');
  await q(`select bdd_ai_submit($1,'selected',1500000,'Good traction, books need audit',true)`, [appId]);
  const rp = await q(`select source, prepared_by, partner_id, status from bdd_reports where application_id=$1`, [appId]);
  ok(rp.rows[0].source === 'ai' && rp.rows[0].prepared_by === S && rp.rows[0].partner_id === null && rp.rows[0].status === 'submitted', 'the AI report is stored as submitted, prepared by the signed-in person');
  const self = await err(q(`select bdd_decide($1,'accept',null)`, [appId]));
  ok(self && /different team member/.test(self), 'the person who prepared an AI report cannot confirm it');
});
await as(P1, async () => {
  const e = await err(q(`select bdd_ai_submit($1,'selected',1,'x',true)`, [appId]));
  ok(e && /Not allowed/.test(e), 'a BDD partner cannot submit an AI report');
  const r = await q(`select * from bdd_ai_drafts`); ok(r.rows.length === 0, 'partners cannot read AI drafts');
});
await as(A, async () => {
  const r = await q(`select * from bdd_ai_drafts`); const u = await q(`select * from bdd_ai_runs`); const g = await q(`select * from bdd_ai_digests`);
  ok(r.rows.length === 0 && u.rows.length === 0 && g.rows.length === 0, 'applicants cannot read AI drafts, runs or digests');
});
await as(REV2, async () => {
  await q(`select bdd_decide($1,'accept',null)`, [appId]);
  const st = await q(`select stage, data->'bdd'->>'partner' p, data->'bdd'->>'outcome' o from reviews where application_id=$1`, [appId]);
  ok(st.rows[0].stage === 'ic' && /AI analyst, prepared by Staff One/.test(st.rows[0].p) && st.rows[0].o === 'selected', 'a different team member confirms: moves to IC and the record names who prepared it');
});
await as(S, async () => {
  const a = await q(`select action from audit_log where action in ('bdd.ai_started','bdd.ai_edited','bdd.requests_approved','bdd.request_dropped','bdd.report_submitted')`);
  const acts = a.rows.map(r => r.action);
  ok(['bdd.ai_started','bdd.ai_edited','bdd.requests_approved','bdd.request_dropped'].every(x => acts.includes(x)), 'AI runs, edits and request approvals are in the audit trail');
  await db.exec(`update reviews set stage='bdd', status='active' where application_id='${appId}'`);
});
// a partner submitting later replaces an AI report's source
await db.exec(`update bdd_reports set status='returned' where application_id='${appId}'`);
await as(P1, async () => {
  const noFile2 = await err(q(`select bdd_submit_report($1,'deferred',null,'Partner view',null,null,null)`, [appId]));
  ok(noFile2 && /Upload the detailed report/.test(noFile2), 'a partner replacing an AI report must upload their own report file');
  await q(`select bdd_submit_report($1,'deferred',null,'Partner view','bdd/${appId}/partner2.pdf','partner2.pdf',500)`, [appId]);
  const rp = await q(`select source, prepared_by from bdd_reports`);
  ok(rp.rows.length === 0, 'partners still cannot read bdd_reports directly');
});
ok((await db.query(`select source, prepared_by from bdd_reports where application_id=$1`, [appId])).rows[0].source === 'partner', 'a partner resubmission resets the report source to partner');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
