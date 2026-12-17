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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
