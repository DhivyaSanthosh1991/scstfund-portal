import { JSDOM } from 'jsdom';
import fs from 'fs';

const WEB = new URL('../web/', import.meta.url).pathname;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

// ---- tiny in-memory Supabase mock ----
function makeMock(tables, opts) {
  let n = 0; const uid = () => 'id' + (++n);
  const embeds = { founders: 'application_id', documents: 'application_id', reviews: 'application_id', notifications: 'application_id', detailed_applications: 'application_id' };
  function builder(table) {
    const st = { op: 'select', filters: [], patch: null, sel: '*', single: false, maybe: false, ret: false };
    const exec = () => {
      const rows = tables[table] || (tables[table] = []);
      if (opts.queries && st.extra) opts.queries.push({ table, extra: st.extra });
      const match = r => st.filters.every(([k, v]) => r[k] === v);
      let out = [];
      if (st.op === 'insert') {
        const r = Object.assign({ id: uid(), created_at: new Date().toISOString(), uploaded_at: new Date().toISOString() }, opts.defaults[table] || {}, st.patch);
        if (table === 'applications') r.applicant_id = opts.user.id;
        rows.push(r); out = [r];
      } else if (st.op === 'update') {
        out = rows.filter(match); out.forEach(r => { Object.assign(r, st.patch); if (table === 'reviews') r.updated_at = new Date(Date.now() + (++n)).toISOString(); });
        if (!st.ret) return { data: null, error: null };
      } else if (st.op === 'delete') {
        tables[table] = rows.filter(r => !match(r)); return { data: null, error: null };
      } else out = rows.filter(match);
      if (st.range) out = out.slice(st.range[0], st.range[1] + 1);
      out = out.map(r => {
        const c = Object.assign({}, r);
        Object.keys(embeds).forEach(t => { if (st.sel.includes(t + '(')) c[t] = (tables[t] || []).filter(x => x[embeds[t]] === r.id).map(x => Object.assign({}, x)); });
        if (c.reviews) c.reviews = c.reviews[0] || null;
        return c;
      });
      if (st.single) return { data: out[0] || null, error: out[0] ? null : { message: 'none' } };
      if (st.maybe) return { data: out[0] || null, error: null };
      return { data: out, error: null };
    };
    const b = {
      select(s) { if (st.op === 'select') st.sel = s || '*'; else st.ret = true; return b; },
      insert(p) { st.op = 'insert'; st.patch = p; return b; },
      update(p) { st.op = 'update'; st.patch = p; return b; },
      delete() { st.op = 'delete'; return b; },
      eq(k, v) { st.filters.push([k, v]); return b; },
      order() { return b; }, limit() { return b; },
      range(a, z) { (st.extra = st.extra || []).push(['range', a, z]); st.range = [a, z]; return b; },
      is(k, v) { (st.extra = st.extra || []).push(['is', k, v]); return b; }, like(k, v) { (st.extra = st.extra || []).push(['like', k, v]); return b; },
      gte(k, v) { (st.extra = st.extra || []).push(['gte', k, v]); return b; }, lte(k, v) { (st.extra = st.extra || []).push(['lte', k, v]); return b; },
      or(v) { (st.extra = st.extra || []).push(['or', v]); return b; },
      single() { st.single = true; return b; }, maybeSingle() { st.maybe = true; return b; },
      then(res, rej) { return Promise.resolve(exec()).then(res, rej); }
    };
    return b;
  }
  return {
    createClient: () => ({
      from: builder,
      rpc: async (name, args) => opts.rpc(name, args, tables),
      auth: {
        onAuthStateChange(cb) { setTimeout(() => cb('INITIAL_SESSION', { user: opts.user }), 5); },
        signInWithOtp: async () => ({ error: null }), verifyOtp: async () => ({ error: null }), signOut: async () => ({})
      },
      functions: { invoke: async (n, a) => opts.invoke ? opts.invoke(n, a) : { data: null, error: new Error('no reader') } },
      storage: { from: () => ({ upload: async () => ({ error: null }), remove: async () => ({}), createSignedUrl: async () => ({ data: { signedUrl: 'https://x' } }) }) }
    })
  };
}

async function load(file, mock) {
  const errors = [];
  const html = fs.readFileSync(WEB + file, 'utf8');
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://apply.example.in/',
    beforeParse(w) {
      w.supabase = mock; w.SCST_CONFIG = { supabaseUrl: 'https://abc.supabase.co', supabaseAnonKey: 'k', bucket: 'application-docs', helpEmail: '' };
      w.scrollTo = () => {}; w.open = () => {};
      w.addEventListener('error', e => errors.push(e.message));
    },
    virtualConsole: (() => { const { VirtualConsole } = await_jsdom; const vc = new VirtualConsole(); vc.on('jsdomError', e => errors.push(e.message)); vc.on('error', e => errors.push(String(e))); return vc; })()
  });
  return { dom, w: dom.window, d: dom.window.document, errors };
}
import * as jsdomNS from 'jsdom';
const await_jsdom = jsdomNS;

function setVal(w, el, v, ev = 'input') {
  if (el.type === 'checkbox') el.checked = v; else el.value = v;
  el.dispatchEvent(new w.Event(ev, { bubbles: true }));
  if (ev === 'input') el.dispatchEvent(new w.Event('change', { bubbles: true }));
}
const click = (w, el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); };

// ================= APPLY PAGE =================
const FY = (() => { const d = new Date(Date.now() + 19800000); const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1; const s = m >= 4 ? y : y - 1; return s + '-' + String((s + 1) % 100).padStart(2, '0'); })();
const APP_DEFAULTS = { status: 'draft', fy: FY, revenue_history: [], funds_raised: [], utilisation: [], milestones: [] };
console.log('Initial application form');
{
  const tables = { applications: [], founders: [], documents: [], notifications: [] };
  const mock = makeMock(tables, {
    user: { id: 'u-app', email: 'founder@kaveri.in' },
    defaults: { applications: APP_DEFAULTS, founders: { has_control: false } },
    rpc: async (name, args, t) => { const a = t.applications[0]; return a.legal_name ? { data: 'SCST-2026-0001', error: null } : { data: null, error: { message: 'Please complete: startup legal name' } }; }
  });
  const { w, d, errors } = await load('apply/index.html', mock);
  await tick(120);
  ok(tables.applications.length === 1 && tables.founders.length === 1, 'signing in creates a draft with one founder');
  ok(d.querySelectorAll('.nav button').length === 5, 'five sections listed');
  ok(!d.getElementById('a-sector') && !d.getElementById('a-stage'), 'sector and stage are not asked in the initial form');
  setVal(w, d.getElementById('a-applicant_name'), 'Murugan');
  setVal(w, d.getElementById('a-mobile'), '9876543210');
  setVal(w, d.getElementById('a-legal_name'), 'Kaveri Agro Pvt Ltd');
  setVal(w, d.getElementById('a-district'), 'Krishnagiri', 'change');
  await tick(700);
  ok(tables.applications[0].applicant_name === 'Murugan' && tables.applications[0].mobile === '9876543210' && tables.applications[0].district === 'Krishnagiri', 'applicant and startup fields autosave');
  ok([...d.querySelectorAll('#a-district option')].some(o => o.value === 'Others'), 'district list includes Others');
  const dts = [...d.querySelectorAll('#a-district option')].map(o => o.value);
  ok(dts.includes('Kanchipuram') && dts.includes('Kanyakumari') && !dts.includes('Kancheepuram') && !dts.includes('Kanniyakumari') && dts.filter(x => x && x !== 'Others').length === 38, 'district list has the 38 districts spelled as in the Google Form');
  ok(/Saved/.test(d.getElementById('save').textContent), 'save status shows Saved');
  ok([...d.querySelectorAll('#a-entity_type option')].some(o => o.value === 'Proprietorship'), 'entity type offers Proprietorship');

  click(w, d.querySelector('[data-go="1"]')); await tick(80);
  const fid = tables.founders[0].id;
  setVal(w, d.getElementById(`fo-${fid}-full_name`), 'Murugan');
  setVal(w, d.getElementById(`fo-${fid}-community`), 'SC', 'change'); await tick(20);
  setVal(w, d.getElementById(`fo-${fid}-equity_pct`), '40');
  ok(/40%/.test(d.getElementById('meter').textContent) && /Needs more than 51%/.test(d.getElementById('meter').textContent), 'meter flags 40% as not enough');
  ok(!!d.querySelector(`[data-cert="${fid}"]`), 'SC founder gets a community certificate upload');
  click(w, d.querySelector('[data-addf]')); await tick(80);
  const f2 = tables.founders[1].id;
  setVal(w, d.getElementById(`fo-${f2}-community`), 'ST', 'change'); await tick(20);
  setVal(w, d.getElementById(`fo-${f2}-equity_pct`), '15');
  click(w, d.querySelector('[data-addf]')); await tick(80);
  const f3 = tables.founders[2].id;
  setVal(w, d.getElementById(`fo-${f3}-community`), 'Other', 'change'); await tick(20);
  ok(!!d.querySelector(`[data-cert="${f3}"]`), 'every founder, including non-SC/ST, gets a community certificate upload');
  click(w, d.querySelector(`[data-rmf="${f3}"]`)); await tick(60);
  setVal(w, d.getElementById(`fo-${fid}-has_control`), true, 'change');
  const mt = d.getElementById('meter').textContent;
  ok(/55%/.test(mt) && /Meets the more-than-51% equity rule/.test(mt) && /holds management control/.test(mt), 'SC + ST combined 55% with control passes');
  await tick(700);
  ok(Number(tables.founders[0].equity_pct) === 40 && tables.founders[0].has_control === true, 'founder fields autosave');

  click(w, d.querySelector('[data-go="2"]')); await tick(60);
  setVal(w, d.getElementById('a-ask_amount'), '5000000'); await tick(700);
  ok(tables.applications[0].ask_amount === 5000000 && !d.querySelector('[data-addr]'), 'funding requirement saves; no detailed budget tables yet');

  click(w, d.querySelector('[data-go="3"]')); await tick(60);
  ok(d.querySelectorAll('input[type=file][data-doc]').length === 2, 'two document slots: pitch deck and incorporation / Udyam');

  click(w, d.querySelector('[data-go="4"]')); await tick(60);
  const items = d.querySelectorAll('#checklist li.no').length;
  ok(items > 0 && d.getElementById('submit-btn').disabled, 'submit stays disabled while items are missing (' + items + ' open)');
  const cl = d.getElementById('checklist').textContent;
  ok(/Community certificate for every founder/.test(cl) && /Pitch deck/.test(cl) && !/Financial statements|cap table/i.test(cl), 'checklist names the stage 1 items only');
  ok(/Incorporation or registration number/.test(cl), 'the incorporation or registration number is required');
  const decl = d.querySelector('.decl').textContent;
  ok(/Tamil Nadu Startup and Innovation Policy/.test(decl) && /natives of Tamil Nadu or of Tamil origin/.test(decl) && /domiciled in India/.test(decl), 'the eligibility conditions are listed above the declarations');
  const boxes = ['declare_accurate','declare_eligibility','declare_selection','declare_location','declare_legal_entity','declare_terms','declare_no_duplicate','consent_processing','consent_sharing'];
  ok(boxes.every(b => !!d.getElementById('a-' + b)), 'every declaration from the Google Form is a checkbox');
  ok(/Selection Committee\/Jury shall be final/.test(decl) && /relocate its registered office to Tamil Nadu/.test(decl) && /Udyam Registration/.test(decl) && /Private Limited Company under the Companies Act, 2013/.test(decl), 'declaration wording matches the form');
  ok(d.querySelectorAll('.check .ta').length >= 6 && /ஏற்றுக்கொள்கிறேன்/.test(decl), 'each declaration has its Tamil text');
  for (const b of boxes) setVal(w, d.getElementById('a-' + b), true, 'change');
  await tick(700);
  ok(boxes.every(b => tables.applications[0][b] === true), 'declarations save');
  click(w, d.querySelector('[data-go="4"]')); await tick(60);
  ok(!/All declarations and consents/.test(d.getElementById('checklist').textContent), 'checklist no longer asks for declarations once all are ticked');
  ok(errors.length === 0, 'no script errors on the form' + (errors.length ? ': ' + errors.join(' | ') : ''));
}

// ---- what the applicant sees after submitting ----
console.log('Applicant status after submitting');
async function doneCase(extra, notices) {
  const tables = {
    applications: [Object.assign({ id: 'A9', applicant_id: 'u-d', status: 'submitted', fy: FY, app_no: 'SCST-2026-0009', applicant_name: 'Raja', legal_name: 'Raja Foods', district: 'Salem', ask_amount: 100000, submitted_at: '2026-12-01T00:00:00Z' }, extra)],
    founders: [{ id: 'F9', application_id: 'A9', position: 0, full_name: 'Raja', community: 'ST', equity_pct: 100 }],
    documents: [], notifications: notices
  };
  const mock = makeMock(tables, { user: { id: 'u-d', email: 'raja@x.in' }, defaults: { applications: APP_DEFAULTS }, rpc: async () => ({}) });
  const { w, d, errors } = await load('apply/index.html', mock);
  await tick(150);
  return { t: d.querySelector('.done-card').textContent, errors };
}
{
  const r1 = await doneCase({}, []);
  ok(/has been received/.test(r1.t) && /SCST-2026-0009/.test(r1.t), 'a new submission shows "received" with the application number');
  const r2 = await doneCase({ screening_result: 'selected', screening_note: 'Please keep ready your cap table', screened_at: '2026-12-02T00:00:00Z' }, []);
  ok(/has been received/.test(r2.t) && !/selected for the next stage/.test(r2.t), 'a decision is not shown before the email is sent');
  const r3 = await doneCase({ screening_result: 'selected', screening_note: 'Please keep ready your cap table', screened_at: '2026-12-02T00:00:00Z' }, [{ application_id: 'A9', kind: 'screening', sent_at: '2026-12-02T01:00:00Z' }]);
  ok(/selected for the next stage/.test(r3.t) && /cap table/.test(r3.t), 'after the email, a selected applicant sees the next step and the note');
  const r4 = await doneCase({ screening_result: 'rejected', screening_note: 'Not a startup as defined', screened_at: '2026-12-02T00:00:00Z' }, [{ application_id: 'A9', kind: 'screening', sent_at: '2026-12-02T01:00:00Z' }]);
  ok(/not selected/i.test(r4.t) && /Not a startup as defined/.test(r4.t) && /apply again/.test(r4.t), 'after the email, a rejected applicant sees the note and may apply again');
  ok(r1.errors.length + r2.errors.length + r3.errors.length + r4.errors.length === 0, 'no script errors on the status page');
}
{
  // rejected last financial year -> a new draft for this year
  const tables = {
    applications: [{ id: 'OLD', applicant_id: 'u-r', status: 'submitted', fy: '2020-21', created_at: '2020-06-01T00:00:00Z', screening_result: 'rejected', app_no: 'SCST-2020-0001' }],
    founders: [], documents: [], notifications: []
  };
  const mock = makeMock(tables, { user: { id: 'u-r', email: 'r@x.in' }, defaults: { applications: APP_DEFAULTS, founders: { has_control: false } }, rpc: async () => ({}) });
  const { w, d } = await load('apply/index.html', mock);
  await tick(150);
  ok(tables.applications.length === 2 && tables.applications[1].fy === FY && !!d.getElementById('a-legal_name'), 'an applicant rejected in an earlier year starts a fresh application');
}

// ================= REVIEW PAGE =================
console.log('Review pipeline');
{
  const now = new Date().toISOString();
  const mk = (id, no, name) => ({ id, status: 'submitted', fy: FY, app_no: no, legal_name: name, applicant_name: 'Owner', mobile: '90000', district: 'Krishnagiri', submitted_at: now, applicant_email: id + '@x.in',
      revenue_history: [], funds_raised: [], utilisation: [], milestones: [], ask_amount: 5000000, control_details: 'MD is SC', consent_at: now });
  const tables = {
    staff: [{ user_id: 'u-staff', email: 's@startuptn.in', full_name: 'Priya', role: 'admin' }],
    applications: [mk('A1', 'SCST-2026-0001', 'Kaveri Agro Pvt Ltd'), mk('A2', 'SCST-2026-0002', 'Salem Snacks')],
    founders: [{ id: 'F1', application_id: 'A1', position: 0, full_name: 'Murugan', community: 'SC', equity_pct: 40, has_control: true, cert_path: 'u/A1/c.pdf', cert_name: 'c.pdf' },
               { id: 'F2', application_id: 'A1', position: 1, full_name: 'Selvi', community: 'ST', equity_pct: 15, has_control: false, cert_path: 'u/A1/d.pdf', cert_name: 'd.pdf' }],
    documents: [{ id: 'D1', application_id: 'A1', kind: 'pitch_deck', path: 'u/A1/p.pdf', file_name: 'deck.pdf', uploaded_by_staff: false }],
    reviews: [{ application_id: 'A1', stage: 'screening', status: 'active', stage_since: now, data: {}, updated_at: now },
              { application_id: 'A2', stage: 'screening', status: 'active', stage_since: now, data: {}, updated_at: now }],
    activity: [], notifications: []
  };
  const calls = [];
  const rpc = async (name, args, t) => {
    calls.push([name, args]);
    if (name !== 'screen_application') return {};
    const a = t.applications.find(x => x.id === args.p_id), r = t.reviews.find(x => x.application_id === args.p_id);
    if (args.p_decision === 'rejected' && !args.p_note) return { error: { message: 'A note for the applicant is required when rejecting' } };
    Object.assign(a, { screening_result: args.p_decision, screening_note: args.p_note, screened_at: new Date().toISOString() });
    r.data = Object.assign({}, r.data, { screening: Object.assign({}, args.p_checks, { outcome: args.p_decision }) });
    r.updated_at = new Date(Date.now() + 5).toISOString();
    if (args.p_decision === 'selected') { r.stage = 'detailed'; r.stage_since = new Date().toISOString(); }
    else Object.assign(r, { status: 'rejected', closed_reason: args.p_note, closed_at_step: 'screening', closed_at: new Date().toISOString() });
    return { data: null, error: null };
  };
  const invoke = async (n, a) => {
    const ap = tables.applications.find(x => x.id === a.body.application_id);
    if (invoke.fail) return { data: { ok: false, error: 'SMTP not set up' }, error: null };
    tables.notifications.push({ application_id: ap.id, kind: 'screening', to_email: ap.applicant_email, sent_at: new Date(Date.now() + 10).toISOString() });
    return { data: { ok: true, to: ap.applicant_email }, error: null };
  };
  const mock = makeMock(tables, { user: { id: 'u-staff', email: 's@startuptn.in' }, defaults: {}, rpc, invoke });
  const { w, d, errors } = await load('review/index.html', mock);
  await tick(150);
  ok(/Kaveri Agro/.test(d.getElementById('main').textContent), 'staff sees the submitted application');
  ok(/Screening/.test(d.querySelector('.flow').textContent) && /Detailed form/.test(d.querySelector('.flow').textContent) && !/SME pitch/.test(d.querySelector('.flow').textContent), 'pipeline starts with Screening and the detailed form; the SME pitch step is gone');
  click(w, d.querySelector('[data-open="A1"]')); await tick(60);
  ok(!!d.querySelector('.drawer'), 'drawer opens');
  click(w, d.querySelector('[data-tab="application"]')); await tick(20);
  ok(/SC\/ST equity 55%/.test(d.querySelector('.drawer').textContent) && /90000/.test(d.querySelector('.drawer').textContent), 'application tab shows 55% SC/ST equity and the mobile number');
  click(w, d.querySelector('[data-tab="workflow"]')); await tick(20);
  const sel = () => d.querySelector('[data-act="sc_select"]');
  ok(sel() && sel().disabled, 'select is locked until the five checks are ticked');
  for (const k of ['certVerified', 'equityVerified', 'controlVerified', 'startupVerified', 'dupChecked']) {
    setVal(w, d.getElementById('f-screening-' + k), true, 'change'); await tick(40);
  }
  ok(tables.reviews[0].data.screening.dupChecked === true, 'screening checks save to the review row');
  ok(sel() && !sel().disabled, 'select unlocks after all five checks');
  click(w, sel()); await tick(30);
  setVal(w, d.getElementById('pend-text'), 'Keep your cap table ready');
  click(w, d.querySelector('[data-act="confirm"]')); await tick(120);
  const call = calls.find(c => c[0] === 'screen_application');
  ok(call && call[1].p_decision === 'selected' && call[1].p_note === 'Keep your cap table ready' && call[1].p_checks.certVerified === true, 'select records the decision, the note and the checks');
  ok(tables.reviews[0].stage === 'detailed', 'selected applicant moves to the detailed application stage');
  ok(/Not sent yet/.test(d.querySelector('.drawer').textContent) && !!d.querySelector('[data-act="send_mail"]'), 'the drawer offers "Send email" and says it has not been sent');
  click(w, d.querySelector('[data-act="send_mail"]')); await tick(150);
  ok(tables.notifications.length === 1 && /Sent to A1@x\.in/i.test(d.querySelector('.drawer').textContent), 'Send email sends once and shows when and to whom');
  ok(!!tables.activity.find(x => /email sent/i.test(x.text)), 'the email is written to the activity log');
  ok(/Send again/.test(d.querySelector('[data-act="send_mail"]').textContent), 'the button changes to "Send again"');

  // rejection needs a note, then the email
  click(w, d.querySelector('[data-act="close"]')); await tick(30);
  click(w, d.querySelector('[data-open="A2"]')); await tick(60);
  for (const k of ['certVerified', 'equityVerified']) { setVal(w, d.getElementById('f-screening-' + k), true, 'change'); await tick(40); }
  click(w, d.querySelector('[data-act="sc_reject"]')); await tick(30);
  const before = calls.length;
  click(w, d.querySelector('[data-act="confirm"]')); await tick(60);
  ok(calls.length === before, 'rejecting without a note is refused on the page');
  setVal(w, d.getElementById('pend-text'), 'Not a startup as defined');
  click(w, d.querySelector('[data-act="confirm"]')); await tick(120);
  ok(tables.reviews[1].status === 'rejected' && tables.reviews[1].closed_reason === 'Not a startup as defined' && tables.reviews[1].closed_at_step === 'screening', 'rejection closes the application with the note');
  ok(/Send email/.test(d.querySelector('[data-act="send_mail"]').textContent) && /Rejected/.test(d.querySelector('.drawer').textContent), 'a rejected application also offers "Send email"');
  invoke.fail = true;
  click(w, d.querySelector('[data-act="send_mail"]')); await tick(120);
  ok(tables.notifications.length === 1 && /SMTP not set up/.test(document_toast(d)), 'a failed send shows the reason and records nothing');
  invoke.fail = false;
  click(w, d.querySelector('[data-act="send_mail"]')); await tick(150);
  ok(tables.notifications.length === 2, 'the rejection email can be sent after a failure');

  // stale write is caught; admin can reopen at screening
  tables.reviews[1].updated_at = 'changed-elsewhere';
  click(w, d.querySelector('[data-act="reopen-toggle"]')); await tick(20);
  click(w, d.querySelector('[data-act="reopen"]')); await tick(100);
  ok(tables.reviews[1].status === 'rejected', 'a write against a stale version is refused');
  click(w, d.querySelector('[data-act="reopen-toggle"]')); await tick(20);
  click(w, d.querySelector('[data-act="reopen"]')); await tick(100);
  ok(tables.reviews[1].status === 'active' && tables.reviews[1].stage === 'screening', 'after reload, an admin can reopen at screening');
  ok(errors.length === 0, 'no script errors in the pipeline' + (errors.length ? ': ' + errors.join(' | ') : ''));
}
function document_toast(d) { const t = d.querySelector('.toast'); return t ? t.textContent : ''; }

// ================= AUTOFILL FROM DOCUMENTS =================
console.log('Document autofill');
{
  const tables = { applications: [], founders: [], documents: [] };
  const readings = {
    incorporation: { legal_name: 'Kaveri Agro Technologies Pvt Ltd', entity_type: 'Private Limited Company', cin: 'U01100TN2023PTC123456', incorporation_date: '2023-05-17', address: '12 Mill Road, Hosur', district: 'Krishnagiri', pincode: '635109' },
    cap_table: { shareholders: [{ name: 'Murugan S', equity_pct: 55 }, { name: 'Lakshmi R', equity_pct: 20 }, { name: 'Seed Ventures LLP', equity_pct: 25 }] },
    pitch_deck: { sector: 'AgriTech', stage: 'early', problem: 'Farmers lose crops to late pest alerts.', ask_amount: 5000000, website: 'javascript:alert(1)', fulltime_employees: -4 },
    community_cert: { holder_name: 'Someone Else', community: 'ST' }
  };
  const mock = makeMock(tables, {
    user: { id: 'u-af', email: 'founder@kaveri.in' },
    defaults: { applications: APP_DEFAULTS, founders: { has_control: false } },
    rpc: async () => ({ data: null, error: null }),
    invoke: async (n, a) => ({ data: { kind: a.body.kind, fields: readings[a.body.kind] }, error: null })
  });
  const { w, d, errors } = await load('apply/index.html', mock);
  await tick(120);
  setVal(w, d.getElementById('a-legal_name'), 'Kaveri Agro Pvt Ltd'); await tick(700);
  const upload = async (kind, input) => {
    Object.defineProperty(input, 'files', { value: [new w.File(['x'], kind + '.pdf', { type: 'application/pdf' })], configurable: true });
    input.dispatchEvent(new w.Event('change', { bubbles: true })); await tick(250);
  };
  click(w, d.querySelector('[data-go="3"]')); await tick(60);
  await upload('incorporation', d.querySelector('[data-doc="incorporation"]'));
  const a = tables.applications[0];
  ok(a.cin === 'U01100TN2023PTC123456' && a.district === 'Krishnagiri' && a.pincode === '635109', 'incorporation certificate fills blank fields');
  ok(a.legal_name === 'Kaveri Agro Pvt Ltd', 'a field the applicant already filled is not overwritten');
  ok(/does not match|the form says/.test(d.querySelector('.auto').textContent) || /the form says/.test(d.querySelector('.auto').textContent), 'a differing legal name is flagged for review');
  await upload('pitch_deck', d.querySelector('[data-doc="pitch_deck"]'));
  ok(a.ask_amount === 5000000 && !a.sector && !a.stage && !a.problem, 'pitch deck fills only the funding ask; fields not on this form stay empty');
  ok(!a.website && a.fulltime_employees == null, 'fields not on this form, and unsafe values, are never written');
  ok(!a.declare_control, 'declarations are never auto-ticked');
  ok(errors.length === 0, 'no script errors during autofill');
  const mock2 = makeMock(tables, { user: { id: 'u-af', email: 'f@k.in' }, defaults: {}, rpc: async () => ({}), invoke: async () => ({ data: null, error: new Error('down') }) });
}


// ================= DETAILED APPLICATION =================
console.log('Detailed application form');
async function detailedCase(opts = {}) {
  const tables = {
    applications: [{ id: 'A7', applicant_id: 'u-dt', status: 'submitted', fy: FY, app_no: 'SCST-2026-0007', applicant_name: 'Murugan', legal_name: 'Kaveri Agro Pvt Ltd', district: 'Krishnagiri', ask_amount: 5000000, submitted_at: '2026-12-01T00:00:00Z', screening_result: 'selected', screening_note: 'Welcome aboard', screened_at: '2026-12-02T00:00:00Z' }],
    founders: [{ id: 'F7', application_id: 'A7', position: 0, full_name: 'Murugan', community: 'SC', equity_pct: 60 }],
    documents: [], detailed_applications: [],
    notifications: opts.noMail ? [] : [{ application_id: 'A7', kind: 'screening', sent_at: '2026-12-02T01:00:00Z' }]
  };
  const calls = [];
  const mock = makeMock(tables, {
    user: { id: 'u-dt', email: 'murugan@kaveri.in' }, defaults: { applications: APP_DEFAULTS },
    rpc: async (name, args, t) => {
      calls.push([name, args]);
      if (name === 'open_detailed') {
        let r = t.detailed_applications[0];
        if (!r) { r = { application_id: args.p_id, status: 'draft', fund_use: [], funding_required: 5000000, declare_accurate: false }; t.detailed_applications.push(r); }
        return { data: Object.assign({}, r), error: null };
      }
      if (name === 'submit_detailed') { const r = t.detailed_applications[0]; if (!r.milestones) return { data: null, error: { message: 'Please complete: key milestones' } }; r.status = 'submitted'; r.submitted_at = new Date().toISOString(); return { data: null, error: null }; }
      return {};
    }
  });
  const ctx = await load('apply/index.html', mock);
  await tick(200);
  return Object.assign(ctx, { tables, calls });
}
{
  const { w, d, errors, tables, calls } = await detailedCase();
  ok(calls.some(c => c[0] === 'open_detailed') && tables.detailed_applications.length === 1, 'a selected applicant whose email was sent gets the detailed form opened');
  ok(/Selected/.test(d.getElementById('app').textContent) && /Welcome aboard/.test(d.getElementById('app').textContent), 'the dashboard shows the selection and the note from StartupTN');
  const nav = [...d.querySelectorAll('.nav button')].map(b => b.textContent.replace(/^[\d✓]+/, '').trim());
  ok(nav.length === 5 && /Founders & product/.test(nav[0]) && /Fund requirement/.test(nav[3]), 'the detailed form has five sections');
  ok(!d.getElementById('d-woman_founder_details') && !d.querySelector('[data-doc="dpiit_certificate"]'), 'conditional questions stay hidden until answered');
  ok(/பெண் நிறுவனர் அல்லது இணை நிறுவனர்/.test(d.getElementById('app').textContent) && d.querySelectorAll('#app .ta').length >= 3, 'detailed form questions show the Tamil text from the Google Form');
  setVal(w, d.getElementById('d-woman_founder'), 'yes', 'change'); await tick(40);
  ok(!!d.getElementById('d-woman_founder_details'), 'a woman founder asks for her name and equity');
  setVal(w, d.getElementById('d-woman_founder_details'), 'Selvi, 20%');
  setVal(w, d.getElementById('d-dpiit'), 'yes', 'change'); await tick(40);
  const dp = d.querySelector('[data-doc="dpiit_certificate"]');
  ok(!!dp, 'DPIIT registration asks for the certificate');
  Object.defineProperty(dp, 'files', { value: [new w.File(['x'], 'dpiit.pdf', { type: 'application/pdf' })], configurable: true });
  dp.dispatchEvent(new w.Event('change', { bubbles: true })); await tick(200);
  ok(tables.documents.some(x => x.kind === 'dpiit_certificate'), 'the DPIIT certificate is uploaded and recorded');
  setVal(w, d.getElementById('d-founder_profile'), 'B.Tech, 8 years in agri');
  setVal(w, d.getElementById('d-product_description'), 'Soil sensors');
  await tick(700);
  const row = tables.detailed_applications[0];
  ok(row.woman_founder === true && row.dpiit === true && row.founder_profile === 'B.Tech, 8 years in agri' && /Saved/.test(d.getElementById('save').textContent), 'answers autosave to the detailed row');

  click(w, d.querySelector('[data-go="1"]')); await tick(60);
  setVal(w, d.getElementById('d-revenue_prev_fy'), '0');
  setVal(w, d.getElementById('d-expenditure_prev_fy'), '1800000');
  setVal(w, d.getElementById('d-emp_male'), '8'); setVal(w, d.getElementById('d-emp_female'), '5'); setVal(w, d.getElementById('d-emp_trans'), '1');
  ok(d.getElementById('emp-total').textContent === '14', 'employee total is worked out');
  setVal(w, d.getElementById('d-initial_investment'), '1000000');
  setVal(w, d.getElementById('d-govt_support'), 'no', 'change'); await tick(40);
  await tick(700);
  ok(row.revenue_prev_fy === 0 && row.govt_support === false && row.emp_trans === 1, 'zero revenue is accepted and saved; yes/no saves as true/false');

  click(w, d.querySelector('[data-go="2"]')); await tick(60);
  for (const [k, v] of [['gtm_strategy', 'Direct sales'], ['target_customers', 'Farmers'], ['lead_channels', 'Referrals'], ['market_demand', 'LOIs'], ['acquisition_plan', '500 to 2000'], ['customer_feedback', 'Positive']]) setVal(w, d.getElementById('d-' + k), v);
  setVal(w, d.getElementById('d-customers_total'), '100'); setVal(w, d.getElementById('d-customers_paying'), '150');
  await tick(700);

  click(w, d.querySelector('[data-go="3"]')); await tick(60);
  ok(d.getElementById('d-funding_required').value === '5000000', 'funding required is prefilled from the first application');
  setVal(w, d.getElementById('d-current_stage'), 'MVP', 'change');
  setVal(w, d.getElementById('d-milestones'), 'Launch'); setVal(w, d.getElementById('d-additional_info'), 'None');
  click(w, d.querySelector('[data-addfu]')); await tick(40);
  click(w, d.querySelector('[data-addfu]')); await tick(40);
  setVal(w, d.getElementById('fu-0-head'), 'Product'); setVal(w, d.getElementById('fu-0-amount'), '2000000');
  setVal(w, d.getElementById('fu-1-head'), 'Team'); setVal(w, d.getElementById('fu-1-amount'), '2500000');
  ok(/500000/.test(d.getElementById('fu-sum').textContent.replace(/,/g, '')) && /left to allocate/.test(d.getElementById('fu-sum').textContent), 'the page shows how much is left to allocate');
  ok(d.getElementById('fu-pct-0').textContent === '40%', 'each line shows its share of the funding');
  setVal(w, d.getElementById('fu-1-amount'), '3000000');
  ok(/Matches the funding required/.test(d.getElementById('fu-sum').textContent), 'matching amounts are confirmed');
  await tick(700);
  ok(Array.isArray(row.fund_use) && row.fund_use.length === 2 && row.fund_use[1].amount === 3000000, 'use of funds saves');

  click(w, d.querySelector('[data-go="4"]')); await tick(60);
  const items = [...d.querySelectorAll('#checklist li.no')].map(li => li.textContent);
  ok(items.length === 1 && /Paying customers cannot be more than total/.test(items[0]) && d.getElementById('submit-btn').disabled, 'paying customers above total customers is flagged and blocks submit');
  click(w, d.querySelector('[data-go="2"]')); await tick(60);
  setVal(w, d.getElementById('d-customers_paying'), '60'); await tick(700);
  click(w, d.querySelector('[data-go="4"]')); await tick(60);
  setVal(w, d.getElementById('d-declare_accurate'), true, 'change'); await tick(40);
  ok(d.querySelectorAll('#checklist li.no').length === 0 && !d.getElementById('submit-btn').disabled, 'submit unlocks when every item is complete');
  click(w, d.getElementById('submit-btn')); await tick(200);
  ok(calls.some(c => c[0] === 'submit_detailed') && row.status === 'submitted', 'submitting calls the server');
  ok(/detailed application has been received/i.test(d.querySelector('.done-card').textContent) && /SCST-2026-0007/.test(d.querySelector('.done-card').textContent), 'the applicant sees the detailed application was received');
  ok(!d.querySelector('.nav'), 'the form is no longer editable after submitting');
  ok(errors.length === 0, 'no script errors on the detailed form' + (errors.length ? ': ' + errors.join(' | ') : ''));
}
{
  const { d, calls, tables } = await detailedCase({ noMail: true });
  ok(!calls.some(c => c[0] === 'open_detailed') && /has been received/.test(d.querySelector('.done-card').textContent), 'before the selection email is sent the applicant sees only the status page');
}

// ================= REVIEW: DETAILED ANSWERS + AUDIT TRAIL =================
console.log('Review: detailed answers and audit trail');
{
  const now = new Date().toISOString();
  const app = { id: 'A5', status: 'submitted', fy: FY, app_no: 'SCST-2026-0005', legal_name: 'Kaveri Agro Pvt Ltd', applicant_name: 'Murugan', mobile: '9', district: 'Krishnagiri', submitted_at: now, applicant_email: 'a5@x.in', revenue_history: [], funds_raised: [], utilisation: [], milestones: [], ask_amount: 5000000, screening_result: 'selected', screened_at: now };
  const mkTables = role => ({
    staff: [{ user_id: 'u-st', email: 's@startuptn.in', full_name: 'Priya', role }],
    applications: [Object.assign({}, app)],
    founders: [{ id: 'F5', application_id: 'A5', position: 0, full_name: 'Murugan', community: 'SC', equity_pct: 60, has_control: true, cert_path: 'u/A5/c.pdf', cert_name: 'c.pdf' }],
    documents: [], activity: [], notifications: [],
    reviews: [{ application_id: 'A5', stage: 'detailed_review', status: 'active', stage_since: now, data: {}, updated_at: now }],
    detailed_applications: [{ application_id: 'A5', status: 'submitted', submitted_at: now, woman_founder: true, woman_founder_details: 'Selvi, 20%', dpiit: false, founder_profile: 'B.Tech', product_description: 'Soil sensors', revenue_prev_fy: 2500000, expenditure_prev_fy: 1800000,
      emp_male: 8, emp_female: 5, emp_trans: 1, gtm_strategy: 'Direct sales', target_customers: 'Farmers', lead_channels: 'Referrals', customers_total: 100, customers_paying: 60, market_demand: 'LOIs', acquisition_plan: 'Grow', customer_feedback: 'Good',
      initial_investment: 1000000, current_stage: 'MVP', funding_required: 5000000, milestones: 'Launch', fund_use: [{ head: 'Product', amount: 2000000 }, { head: 'Team', amount: 3000000 }], govt_support: false, additional_info: 'None', declare_accurate: true }],
    audit_log: [
      { id: 3, at: now, actor_id: 'u-st', actor_name: 'Priya', actor_email: 's@startuptn.in', actor_role: 'admin', action: 'record.edited', summary: 'Edited bdd.partner', application_id: 'A5', app_no: 'SCST-2026-0005', startup: 'Kaveri Agro Pvt Ltd', details: { changes: [{ field: 'bdd.partner', from: '', to: 'Acme Advisors' }] } },
      { id: 2, at: now, actor_id: 'u-st', actor_name: 'Priya', actor_email: 's@startuptn.in', actor_role: 'admin', action: 'screening.selected', summary: 'Screening: selected for the detailed application', application_id: 'A5', app_no: 'SCST-2026-0005', startup: 'Kaveri Agro Pvt Ltd', details: { note: 'Welcome' } },
      { id: 1, at: now, actor_id: null, actor_name: 'System (no signed-in user)', actor_email: null, actor_role: 'system', action: 'staff.added', summary: 'Added s@startuptn.in as admin', application_id: null, app_no: null, startup: null, details: {} }]
  });
  // admin
  {
    const tables = mkTables('admin'); const calls = []; const queries = [];
    const mock = makeMock(tables, { user: { id: 'u-st', email: 's@startuptn.in' }, defaults: {}, queries,
      rpc: async (n, a) => { calls.push([n, a]); if (n === 'audit_team') return { data: [{ user_id: 'u-st', full_name: 'Priya', email: 's@startuptn.in', role: 'admin', last_sign_in_at: now, actions_30d: 12 }, { user_id: 'u-2', full_name: 'Ravi', email: 'r@startuptn.in', role: 'reviewer', last_sign_in_at: null, actions_30d: 0 }], error: null }; return {}; } });
    const { w, d, errors } = await load('review/index.html', mock);
    await tick(200);
    ok(!!d.querySelector('[data-view="audit"]'), 'an admin sees the Audit trail tab');
    click(w, d.querySelector('[data-open="A5"]')); await tick(80);
    click(w, d.querySelector('[data-tab="application"]')); await tick(20);
    const t = d.querySelector('.drawer').textContent;
    ok(/Detailed application/.test(t) && /Soil sensors/.test(t) && /Selvi, 20%/.test(t) && /Product/.test(t) && /60%/.test(t), 'the application tab shows the detailed answers and the use of funds');
    ok(!/Business\s*Problem/.test(t), 'empty legacy business cards are hidden');
    click(w, d.querySelector('[data-file]')); await tick(40);
    ok(calls.some(c => c[0] === 'audit_note' && c[1].p_action === 'document.viewed' && c[1].p_details.name === 'c.pdf' && c[1].p_app === 'A5'), 'opening a certificate records who opened it');
    click(w, d.querySelector('[data-tab="workflow"]')); await tick(20);
    ok(!d.querySelector('[data-act="d_received"]') && /Read it in the/.test(d.querySelector('.drawer').textContent), 'the manual "received" button is gone; review step points to the Application tab');
    click(w, d.querySelector('[data-act="close"]')); await tick(30);
    click(w, d.querySelector('[data-view="audit"]')); await tick(250);
    const m = d.getElementById('main').textContent;
    ok(/Audit trail/.test(m) && /Priya/.test(m) && /Screening: selected/.test(m) && /System \(no signed-in user\)/.test(m), 'the audit page lists who did what, including database-level changes');
    ok(/Fund-team logins/.test(m) && /Ravi/.test(m) && /Never/.test(m) && /12/.test(m), 'the audit page shows each login with last sign-in and activity');
    d.querySelector('details summary').click();
    ok(/Acme Advisors/.test(d.querySelector('ul.chg').textContent) && /BDD partner/.test(d.querySelector('ul.chg').textContent), 'an edit shows the field, old and new value');
    ok(/Welcome/.test(m), 'a decision note is shown');
    const before = queries.length;
    setVal(w, d.getElementById('aud-cat'), 'screening.', 'change'); await tick(120);
    ok(queries.slice(before).some(q => q.table === 'audit_log' && q.extra.some(e => e[0] === 'like' && e[2] === 'screening.%')), 'choosing a category filters on the server');
    setVal(w, d.getElementById('aud-actor'), 'system', 'change'); await tick(120);
    ok(queries.some(q => q.extra.some(e => e[0] === 'is' && e[1] === 'actor_id')), 'choosing System filters on entries with no signed-in user');
    setVal(w, d.getElementById('aud-from'), '2026-12-01', 'change'); await tick(120);
    ok(queries.some(q => q.extra.some(e => e[0] === 'gte' && /2026-12-01T00:00:00\+05:30/.test(e[2]))), 'date filters use India time');
    click(w, d.querySelector('[data-openapp="A5"]')); await tick(80);
    ok(!!d.querySelector('.drawer') && !d.querySelector('table.aud'), 'an application number in the audit trail opens that application');
    ok(errors.length === 0, 'no script errors on the audit page' + (errors.length ? ': ' + errors.join(' | ') : ''));
  }
  // non-admin
  {
    const tables = mkTables('reviewer');
    const mock = makeMock(tables, { user: { id: 'u-st', email: 's@startuptn.in' }, defaults: {}, rpc: async () => ({}) });
    const { d } = await load('review/index.html', mock);
    await tick(200);
    ok(!d.querySelector('[data-view]') && /Kaveri Agro/.test(d.getElementById('main').textContent), 'fund-team members who are not admins do not see the Audit trail tab');
  }
}

// ================= REVIEW: BDD STEP =================
console.log('Review: BDD partners, report decision, partners tab');
{
  const now = new Date().toISOString();
  const tables = {
    staff: [{ user_id: 'u-staff', email: 's@startuptn.in', full_name: 'Priya', role: 'admin' },
            { user_id: 'u-p1', email: 'p1@bdd.in', full_name: 'Anand Advisors', role: 'bdd_partner' }],
    applications: [{ id: 'B1', status: 'submitted', fy: FY, app_no: 'SCST-2026-0007', legal_name: 'Cauvery Foods', applicant_name: 'Owner', mobile: '9', district: 'Salem', submitted_at: now, applicant_email: 'o@x.in',
      revenue_history: [], funds_raised: [], utilisation: [], milestones: [], ask_amount: 1, consent_at: now }],
    founders: [], documents: [{ id: 'RD1', application_id: 'B1', kind: 'bdd_report', path: 'bdd/B1/r.pdf', file_name: 'r.pdf', uploaded_by_staff: true }],
    reviews: [{ application_id: 'B1', stage: 'bdd', status: 'active', stage_since: now, data: {}, updated_at: now }],
    activity: [], notifications: [], bdd_assignments: [], bdd_meetings: [], bdd_reports: [], bdd_invites: [{ email: 'p1@bdd.in', full_name: 'Anand Advisors', firm: 'Anand & Co' }, { email: 'new@bdd.in', full_name: 'New Person' }]
  };
  const calls = [];
  const rpc = async (name, args, t) => {
    calls.push([name, args]);
    if (name === 'bdd_assign') { t.bdd_assignments.push({ application_id: args.p_app, partner_id: args.p_partner, assigned_at: now, active: true }); return { data: null, error: null }; }
    if (name === 'bdd_unassign') { t.bdd_assignments.forEach(x => { if (x.partner_id === args.p_partner) x.active = false; }); return { data: null, error: null }; }
    if (name === 'bdd_decide') {
      if (args.p_action === 'return' && !args.p_note) return { error: { message: 'Enter a note' } };
      const r = t.reviews[0], b = t.bdd_reports[0];
      if (args.p_action === 'accept') { r.stage = 'ic'; b.status = 'confirmed'; b.decision = 'accepted'; }
      if (args.p_action === 'return') { b.status = 'returned'; b.decision = 'returned'; b.decision_note = args.p_note; }
      return { data: null, error: null };
    }
    if (name === 'bdd_invite') { t.bdd_invites.push({ email: args.p_email, full_name: args.p_name, firm: args.p_firm }); return { data: null, error: null }; }
    if (name === 'bdd_remove_partner') { t.staff = t.staff.filter(x => x.user_id !== args.p_user); return { data: null, error: null }; }
    if (name === 'bdd_transcript') return { data: '[00:00:01] Anand: Welcome', error: null };
    return {};
  };
  const invoke = async (n, a) => { calls.push(['fn:' + n, a.body]); return { data: { ok: true, transcript: 'ready' }, error: null }; };
  const mock = makeMock(tables, { user: { id: 'u-staff', email: 's@startuptn.in' }, defaults: {}, rpc, invoke });
  const { w, d, errors } = await load('review/index.html', mock);
  await tick(150);
  ok(/Assign a BDD partner/.test(d.getElementById('main').textContent), 'list says to assign a BDD partner when none is assigned');
  click(w, d.querySelector('[data-open="B1"]')); await tick(120);
  ok(!!d.getElementById('bdd-pick') && /Anand Advisors/.test(d.getElementById('bdd-pick').textContent), 'BDD step offers the registered partners');
  ok(!!d.getElementById('f-bdd-imReceivedOn'), 'manual IM entry is still available as a fallback');
  click(w, d.querySelector('[data-act="bdd-assign"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_assign' && c[1].p_app === 'B1' && c[1].p_partner === 'u-p1'), 'assigning calls the database function with the partner');
  ok(/Anand Advisors/.test(d.querySelector('.drawer').textContent) && !d.getElementById('bdd-pick'), 'the partner now shows as assigned');
  ok(/Awaiting the BDD partner/.test(d.getElementById('main').textContent), 'list now says it is waiting for the partner');
  // partner submits a report; fund team reopens the drawer
  tables.bdd_reports.push({ application_id: 'B1', partner_id: 'u-p1', outcome: 'selected', recommended_amount: 2500000, observations: 'Strong traction', status: 'submitted', submitted_at: now, report_doc_id: 'RD1' });
  tables.bdd_meetings.push({ id: 'M1', application_id: 'B1', topic: 'BDD discussion', starts_at: new Date(Date.now() - 86400000).toISOString(), duration_min: 60, join_url: 'https://meet.google.com/abc-defg-hi1', status: 'held', transcript_status: 'ready' });
  click(w, d.querySelector('[data-act="close"]')); await tick(30);
  click(w, d.querySelector('[data-open="B1"]')); await tick(150);
  const dr = d.querySelector('.drawer').textContent;
  ok(/Select for funding/.test(dr) && /25,00,000/.test(dr) && /Strong traction/.test(dr) && /Awaiting your decision/.test(dr), 'fund team sees the partner outcome, amount and observations');
  ok(!!d.querySelector('[data-file="bdd/B1/r.pdf"]'), 'the report file can be opened');
  ok(!!d.querySelector('[data-act="bdd_accept"]') && !!d.querySelector('[data-act="bdd_return"]') && !!d.querySelector('[data-act="bdd_reject"]'), 'accept, send back and reject are offered');
  click(w, d.querySelector('[data-act="bdd-tview"]')); await tick(80);
  ok(/Welcome/.test(d.body.textContent) && !!d.querySelector('[data-act="tclose"]'), 'the Meet transcript opens');
  click(w, d.querySelector('[data-act="tclose"]')); await tick(30);
  click(w, d.querySelector('[data-act="bdd_return"]')); await tick(30);
  click(w, d.querySelector('[data-act="confirm"]')); await tick(30);
  ok(!calls.some(c => c[0] === 'bdd_decide'), 'sending back without saying why is not submitted');
  setVal(w, d.getElementById('pend-text'), 'Add the customer calls');
  click(w, d.querySelector('[data-act="confirm"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_decide' && c[1].p_action === 'return' && c[1].p_note === 'Add the customer calls'), 'send back records the note');
  tables.bdd_reports[0].status = 'submitted'; tables.bdd_reports[0].decision = null;
  click(w, d.querySelector('[data-act="close"]')); await tick(30);
  click(w, d.querySelector('[data-open="B1"]')); await tick(150);
  click(w, d.querySelector('[data-act="bdd_accept"]')); await tick(30);
  click(w, d.querySelector('[data-act="confirm"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_decide' && c[1].p_action === 'accept'), 'accepting calls the database function');
  ok(tables.reviews[0].stage === 'ic', 'accepting moves the startup to the Investment Committee');
  // partners tab
  click(w, d.querySelector('[data-act="close"]')); await tick(30);
  const tab = [...d.querySelectorAll('[data-view]')].find(x => x.dataset.view === 'partners');
  ok(!!tab, 'admin sees the BDD partners tab');
  click(w, tab); await tick(150);
  const pv = d.getElementById('main').textContent;
  ok(/Anand Advisors/.test(pv) && /Signed in/.test(pv) && /New Person/.test(pv) && /Invited, not signed in yet/.test(pv), 'partners tab lists signed-in and invited partners');
  setVal(w, d.getElementById('p-name'), 'Second Firm'); setVal(w, d.getElementById('p-email'), 'second@bdd.in');
  click(w, d.querySelector('[data-act="p-invite"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_invite' && c[1].p_email === 'second@bdd.in' && c[1].p_name === 'Second Firm'), 'inviting a partner calls the database function');
  ok(/Second Firm/.test(d.getElementById('main').textContent), 'the new invitation appears in the list');
  click(w, d.querySelector('[data-act="p-remove"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_remove_partner' && c[1].p_user === 'u-p1'), 'removing a partner calls the database function');
  ok(errors.length === 0, 'no script errors in the BDD review step: ' + errors.join(' | '));
}

// ================= BDD PARTNER PAGE =================
console.log('BDD partner page');
{
  const now = new Date().toISOString();
  const detail = {
    application: { id: 'B1', app_no: 'SCST-2026-0007', fy: FY, legal_name: 'Cauvery Foods', sector: 'FoodTech', cin: 'U1', district: 'Salem', applicant_name: 'Owner', ask_amount: 5000000 },
    review: { stage: 'bdd', status: 'active' },
    founders: [{ full_name: 'Murugan', designation: 'CEO', community: 'SC', equity_pct: 60, has_control: true, email: 'm@x.in' }],
    detailed: { status: 'submitted', submitted_at: now, product_description: 'Millet snacks', funding_required: 4000000, fund_use: [{ head: 'Machinery', amount: 3000000 }] },
    documents: [{ id: 'D1', kind: 'pitch_deck', file_name: 'deck.pdf', path: 'u/B1/deck.pdf', uploaded_at: now }],
    meetings: [{ id: 'M1', topic: 'BDD discussion', starts_at: new Date(Date.now() - 86400000).toISOString(), duration_min: 60, join_url: 'https://meet.google.com/abc-defg-hi1', status: 'scheduled', transcript_status: 'none', has_transcript: false },
               { id: 'M2', topic: 'Follow-up', starts_at: new Date(Date.now() - 172800000).toISOString(), duration_min: 30, join_url: 'https://meet.google.com/abc-defg-hi2', status: 'held', transcript_status: 'ready', has_transcript: true, transcript_at: now }],
    report: null
  };
  const calls = [], uploads = [];
  const rpc = async (name, args) => {
    calls.push([name, args]);
    if (name === 'bdd_whoami') return { data: { role: 'bdd_partner', name: 'Anand Advisors', email: 'p1@bdd.in' }, error: null };
    if (name === 'bdd_my_startups') return { data: [{ id: 'B1', app_no: 'SCST-2026-0007', legal_name: 'Cauvery Foods', sector: 'FoodTech', fy: FY, open: true, report_status: detail.report ? detail.report.status : null, next_meeting: null }], error: null };
    if (name === 'bdd_startup') return { data: JSON.parse(JSON.stringify(detail)), error: null };
    if (name === 'bdd_transcript') return { data: '[00:00:03] Murugan: We started in 2024', error: null };
    if (name === 'bdd_submit_report') {
      detail.report = { outcome: args.p_outcome, recommended_amount: args.p_amount, observations: args.p_observations, status: 'submitted', submitted_at: now };
      if (args.p_path) detail.documents.push({ id: 'D2', kind: 'bdd_report', file_name: args.p_file_name, path: args.p_path, uploaded_at: now });
      return { data: null, error: null };
    }
    return {};
  };
  const invoke = async (n, a) => { calls.push(['fn:' + n, a.body]); return { data: a.body.action === 'create' ? { ok: true, meeting_id: 'M3', join_url: 'https://meet.google.com/abc-defg-hi3', emailed: true, invited: 3 } : { ok: true, transcript: 'waiting' }, error: null }; };
  const mock = makeMock({}, { user: { id: 'u-p1', email: 'p1@bdd.in' }, defaults: {}, rpc, invoke });
  const orig = mock.createClient;
  mock.createClient = (...a) => { const c = orig(...a); c.storage = { from: () => ({ upload: async (path, file) => { uploads.push([path, file.type]); return { error: null }; }, createSignedUrl: async () => ({ data: { signedUrl: 'https://x' } }) }) }; return c; };
  const { w, d, errors } = await load('bdd/index.html', mock);
  await tick(150);
  ok(/Anand Advisors/.test(d.getElementById('main').textContent) && /Cauvery Foods/.test(d.getElementById('main').textContent), 'partner sees their assigned startup');
  ok(/Awaiting your report/.test(d.getElementById('main').textContent), 'status tells them a report is due');
  click(w, d.querySelector('[data-open="B1"]')); await tick(120);
  const t = d.getElementById('main').textContent;
  ok(/Murugan/.test(t) && /Millet snacks/.test(t) && /deck\.pdf/.test(t), 'detail shows founders, detailed answers and documents');
  ok(!/Screening|Review notes|audit/i.test(d.querySelector('.stack').textContent), 'no fund-team internals are shown to the partner');
  click(w, d.querySelector('[data-file="u/B1/deck.pdf"]')); await tick(50);
  ok(calls.some(c => c[0] === 'audit_note' && c[1].p_app === 'B1'), 'opening a document is recorded');
  // transcript
  click(w, d.querySelector('[data-tview="M2"]')); await tick(80);
  ok(/We started in 2024/.test(d.body.textContent), 'partner can read a saved transcript');
  click(w, d.querySelector('[data-act="tclose"]')); await tick(20);
  click(w, d.querySelector('[data-tfetch="M1"]')); await tick(100);
  ok(calls.some(c => c[0] === 'fn:bdd-meeting' && c[1].action === 'transcript' && c[1].meeting_id === 'M1'), 'a past meeting offers to fetch its transcript from Google Meet');
  // schedule
  click(w, d.querySelector('[data-act="schedule"]')); await tick(30);
  ok(/Choose the date and time/.test(d.getElementById('main').textContent), 'scheduling needs a date and time');
  setVal(w, d.getElementById('m-start'), '2020-01-01T10:00');
  click(w, d.querySelector('[data-act="schedule"]')); await tick(30);
  ok(/future/.test(d.getElementById('main').textContent), 'a time in the past is refused');
  const fut = new Date(Date.now() + 3 * 86400000); const pad = n => String(n).padStart(2, '0');
  setVal(w, d.getElementById('m-start'), `${fut.getFullYear()}-${pad(fut.getMonth() + 1)}-${pad(fut.getDate())}T10:30`);
  setVal(w, d.getElementById('m-extra'), 'not-an-email');
  click(w, d.querySelector('[data-act="schedule"]')); await tick(30);
  ok(/Check the email addresses/.test(d.getElementById('main').textContent), 'bad invitee addresses are caught');
  setVal(w, d.getElementById('m-extra'), 'ic@startuptn.in, x@y.in');
  click(w, d.querySelector('[data-act="schedule"]')); await tick(150);
  const mc = calls.find(c => c[0] === 'fn:bdd-meeting' && c[1].action === 'create');
  ok(mc && mc[1].application_id === 'B1' && /^\d{4}-\d\d-\d\dT.*Z$/.test(mc[1].starts_at) && mc[1].duration_min === 60 && mc[1].extra_emails.length === 2, 'scheduling sends the start time (UTC), length and invitees to the meeting function');
  // report
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(30);
  ok(/Choose an outcome/.test(d.getElementById('main').textContent), 'report needs an outcome');
  const radio = d.querySelector('input[name="outcome"][value="selected"]'); radio.checked = true; radio.dispatchEvent(new w.Event('change', { bubbles: true })); await tick(20);
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(30);
  ok(/Enter the funding/.test(d.getElementById('main').textContent), 'a selected outcome needs an amount');
  setVal(w, d.getElementById('r-amount'), '25,00,000');
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(30);
  ok(/key observations/.test(d.getElementById('main').textContent), 'report needs observations');
  setVal(w, d.getElementById('r-obs'), 'Strong traction; audited books pending');
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(30);
  ok(/Upload the detailed report/.test(d.getElementById('main').textContent), 'report file is required');
  const fi = d.getElementById('r-file');
  const bad = new w.File(['x'], 'notes.docx', { type: 'application/msword' });
  Object.defineProperty(fi, 'files', { value: [bad], configurable: true }); fi.dispatchEvent(new w.Event('change', { bubbles: true })); await tick(20);
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(30);
  ok(/must be a PDF/.test(d.getElementById('main').textContent), 'only PDFs are accepted');
  const fi2 = d.getElementById('r-file');
  const pdf = new w.File(['%PDF-1.4'], 'My Report.pdf', { type: 'application/pdf' });
  Object.defineProperty(fi2, 'files', { value: [pdf], configurable: true }); fi2.dispatchEvent(new w.Event('change', { bubbles: true })); await tick(20);
  click(w, d.querySelector('[data-act="submit-report"]')); await tick(200);
  ok(uploads.length === 1 && /^bdd\/B1\/report-\d+-My_Report\.pdf$/.test(uploads[0][0]) && uploads[0][1] === 'application/pdf', 'the PDF is uploaded under bdd/<startup id>/');
  const sr = calls.find(c => c[0] === 'bdd_submit_report');
  ok(sr && sr[1].p_outcome === 'selected' && sr[1].p_amount === 2500000 && sr[1].p_app === 'B1' && /^bdd\/B1\//.test(sr[1].p_path), 'the outcome, amount (parsed from 25,00,000), observations and file are submitted');
  ok(/Submitted on/.test(d.getElementById('main').textContent) || /Update report/.test(d.getElementById('main').textContent), 'after submitting the partner sees the report as submitted');
  ok(errors.length === 0, 'no script errors on the partner page: ' + errors.join(' | '));
}
console.log('BDD partner page: access');
{
  const mk = (who) => makeMock({}, { user: { id: 'u-x', email: 'x@y.in' }, defaults: {}, rpc: async (n) => n === 'bdd_whoami' ? { data: who, error: null } : { data: [], error: null } });
  let r = await load('bdd/index.html', mk(null)); await tick(120);
  ok(/No access/.test(r.d.getElementById('main').textContent) && /x@y\.in/.test(r.d.getElementById('main').textContent), 'someone who was never invited sees no access');
  r = await load('bdd/index.html', mk({ role: 'admin', name: 'Priya' })); await tick(120);
  ok(/for BDD partners/.test(r.d.getElementById('main').textContent) && !!r.d.querySelector('a[href="../review/"]'), 'fund-team staff are pointed to the review page');
  const m3 = makeMock({}, { user: null, defaults: {}, rpc: async () => ({}) });
  r = await load('bdd/index.html', m3); await tick(80);
  ok(!!r.d.getElementById('auth-form') && /invited/.test(r.d.getElementById('main').textContent), 'signed-out visitors see the partner sign-in');
}


// ================= REVIEW: AI BDD ANALYST =================
console.log('Review: AI BDD analyst, document requests, AI report');
{
  const now = new Date().toISOString();
  const REPORT = {
    snapshot: { startup: 'Cauvery Foods', headline: 'A food processor with early revenue.', basis: 'Application and 2 documents.' },
    credibility_gate: { status: 'Needs verification', reasons: ['KYC pending'] }, venture_scale: 3, venture_scale_note: 'Regional',
    eligibility: [{ criterion: 'SC/ST equity above 51%', status: 'Likely met', evidence: 'Cap table', action: 'Confirm with MOA' }],
    story: 'Story text', data_room: [{ item: 'Audited financials', status: 'Received', note: '' }], validation: [{ area: 'Problem', status: 'Partially validated', evidence: 'Founders only' }],
    scores: ['Founder quality and execution:15', 'Problem strength:10', 'Customer and ICP clarity:10', 'Evidence and traction:15', 'Market opportunity:10', 'Business model:10', 'Unit economics and path to profit:10', 'Competition and defensibility:7', 'Financial discipline:7', 'Funding ask, use of funds and milestones:6']
      .map(x => { const [area, max] = x.split(':'); return { area, max: Number(max), score: Math.round(Number(max) * 0.6), interpretation: 'why ' + area, evidence: 'ev' }; }),
    total: 60, tier: 'C', product_and_market: 'PM', business_and_finance: 'BF', funding_ask: 'FA',
    risks: [{ area: 'Concentration', level: 'High', observation: 'One customer', action: 'Get contracts' }], inconsistencies: [{ issue: 'CIN differs', sources: 'MOA vs FS' }],
    recommendation: { outcome: 'selected', recommended_amount: 2000000, rationale: 'Good', conditions: ['KYC'], next_step: 'Proceed' },
    roadmap: [{ window: 'Days 1-30', actions: ['Collect KYC'] }], pending_verification: ['Site visit'], evidence_reviewed: [{ name: 'fs.pdf', note: 'finances' }],
    flags: ['The draft recommends selection but the score puts this startup in tier C (60/100). Check the recommendation before confirming.'],
    generated: { model: 'claude-test', at: now, documents: 2, meetings: 1 }
  };
  const tables = {
    staff: [{ user_id: 'u-staff', email: 's@startuptn.in', full_name: 'Priya', role: 'reviewer' }],
    applications: [{ id: 'C1', status: 'submitted', fy: FY, app_no: 'SCST-2026-0011', legal_name: 'Cauvery Foods', applicant_name: 'Owner', mobile: '9', district: 'Salem', submitted_at: now, applicant_email: 'o@x.in',
      revenue_history: [], funds_raised: [], utilisation: [], milestones: [], ask_amount: 1, consent_at: now }],
    founders: [], documents: [
      { id: 'DA', application_id: 'C1', kind: 'financials', path: 'u/C1/fs.pdf', file_name: 'fs.pdf', uploaded_by_staff: false },
      { id: 'DB', application_id: 'C1', kind: 'pitch_deck', path: 'u/C1/deck.pdf', file_name: 'deck.pdf', uploaded_by_staff: false }],
    reviews: [{ application_id: 'C1', stage: 'bdd', status: 'active', stage_since: now, data: {}, updated_at: now }],
    activity: [], notifications: [], bdd_assignments: [], bdd_reports: [], bdd_invites: [],
    bdd_meetings: [{ id: 'M9', application_id: 'C1', topic: 'BDD call', starts_at: now, duration_min: 60, join_url: 'https://meet.google.com/abc-defg-hij', status: 'held', transcript_status: 'ready', transcript_at: now }],
    bdd_ai_runs: [], bdd_ai_digests: [], bdd_doc_requests: [], bdd_ai_drafts: []
  };
  const calls = [];
  const rpc = async (name, args, t) => {
    calls.push([name, args]);
    if (name === 'bdd_req_add') { t.bdd_doc_requests.push({ id: 'Q' + (t.bdd_doc_requests.length + 1), application_id: args.p_app, title: args.p_title, detail: args.p_detail, status: 'proposed', source: 'staff', position: 9 }); return { data: 'x', error: null }; }
    if (name === 'bdd_req_update') { const r = t.bdd_doc_requests.find(x => x.id === args.p_id); r.title = args.p_title; r.detail = args.p_detail; return { data: null, error: null }; }
    if (name === 'bdd_req_drop') { const r = t.bdd_doc_requests.find(x => x.id === args.p_id); r.status = 'dropped'; return { data: null, error: null }; }
    if (name === 'bdd_req_approve') { t.bdd_doc_requests.forEach(r => { if (r.status === 'proposed') r.status = 'approved'; }); return { data: 2, error: null }; }
    if (name === 'bdd_ai_save') { const r = args.p_report; const tot = r.scores.reduce((s, x) => s + x.score, 0); t.bdd_ai_drafts[0].report = r; return { data: { total: tot, tier: tot >= 80 ? 'A' : tot >= 65 ? 'B' : tot >= 50 ? 'C' : 'D' }, error: null }; }
    if (name === 'bdd_ai_submit') {
      if (!args.p_reviewed) return { error: { message: 'Confirm that you have read the whole report' } };
      t.bdd_reports.push({ application_id: 'C1', partner_id: null, outcome: args.p_outcome, recommended_amount: args.p_amount, observations: args.p_observations, status: 'submitted', submitted_at: now, source: 'ai', prepared_by: 'u-staff', report_doc_id: null });
      return { data: null, error: null };
    }
    return {};
  };
  const invoke = async (n, a) => {
    calls.push(['fn:' + n, a.body]);
    if (n === 'bdd-ai') {
      const k = a.body.action;
      if (k === 'digest') { tables.bdd_ai_runs.push({ application_id: 'C1', id: 'r1', kind: 'digest', status: 'done', started_at: now, finished_at: now, output: { read: 2, remaining: 0 }, inputs: {} }); tables.documents.filter(x => !x.uploaded_by_staff && !tables.bdd_ai_digests.some(g => g.document_id === x.id)).forEach(x => tables.bdd_ai_digests.push({ application_id: 'C1', document_id: x.id, digest: { readable: x.id !== 'DB' } })); }
      if (k === 'brief') tables.bdd_ai_runs.push({ application_id: 'C1', id: 'r2', kind: 'brief', status: 'done', started_at: now, finished_at: now, output: { summary: 'Brief summary <b>x</b>', strengths: ['Strong founder'], concerns: [{ concern: 'Debt', why_it_matters: 'Cash' }], red_flags: [], questions: [{ area: 'Finance', question: 'What is your burn?' }], documents_to_ask_for: [] }, inputs: {} });
      if (k === 'requests') { tables.bdd_ai_runs.push({ application_id: 'C1', id: 'r3', kind: 'requests', status: 'done', started_at: now, finished_at: now, output: { proposed: 1 }, inputs: {} }); tables.bdd_doc_requests.push({ id: 'Q1', application_id: 'C1', title: 'GST returns', detail: '12 months Why: verify revenue', status: 'proposed', source: 'ai', position: 1 }); }
      if (k === 'notes') tables.bdd_ai_runs.push({ application_id: 'C1', id: 'r4', kind: 'notes', status: 'done', subject_id: a.body.meeting_id, started_at: now, finished_at: now, output: { summary: 'They discussed pricing', key_points: ['Pricing'], claims: [{ topic: 'Customers', claim: '40 customers', support: 'Stated only' }], commitments: [], documents_mentioned: [], concerns: [], follow_up_questions: [] }, inputs: {} });
      if (k === 'report') { tables.bdd_ai_runs.push({ application_id: 'C1', id: 'r5', kind: 'report', status: 'done', started_at: now, finished_at: now, output: {}, inputs: {} }); tables.bdd_ai_drafts.push({ application_id: 'C1', report: JSON.parse(JSON.stringify(REPORT)), total: 60, tier: 'C', generated_at: now, edited_by: null, edited_at: null }); }
      return { data: { ok: true, run_id: 'r' }, error: null };
    }
    return { data: { ok: true }, error: null };
  };
  const mock = makeMock(tables, { user: { id: 'u-staff', email: 's@startuptn.in' }, defaults: {}, rpc, invoke });
  const { w, d, errors } = await load('review/index.html', mock);
  let opened = null; w.open = () => { opened = { html: '', document: { open() {}, write(h) { opened.html += h; }, close() {} }, focus() {}, print() {} }; return opened; };
  await tick(150);
  click(w, d.querySelector('[data-open="C1"]')); await tick(150);
  const dr = () => d.querySelector('.drawer');
  ok(/AI BDD analyst/.test(dr().textContent) && /AI-generated, checked by people/.test(dr().textContent), 'the BDD step shows the AI analyst panel, labelled as AI');
  ok(/Anthropic/.test(dr().textContent) && /cannot visit the startup/.test(dr().textContent), 'the panel says what the AI cannot do and that documents go to Anthropic');
  ok(!!dr().querySelector('[data-act="ai-report"]') && dr().querySelector('[data-act="ai-report"]').disabled, 'drafting the report is disabled until the documents are read');
  ok(/0 of 2 documents read/.test(dr().textContent), 'it counts the documents read');
  click(w, dr().querySelector('[data-act="ai-digest"]')); await tick(150);
  ok(calls.some(c => c[0] === 'fn:bdd-ai' && c[1].action === 'digest' && c[1].application_id === 'C1'), 'reading starts the AI function for this startup');
  ok(/2 of 2 documents read/.test(dr().textContent) && /deck\.pdf/.test(dr().textContent) && /Could not be read automatically/.test(dr().textContent), 'unreadable files are named so a person opens them');
  ok(!dr().querySelector('[data-act="ai-report"]').disabled, 'the report can be drafted once everything is read');
  click(w, dr().querySelector('[data-act="ai-brief"]')); await tick(150);
  ok(/Read the brief/.test(dr().textContent) && /What is your burn\?/.test(dr().textContent) && /Strong founder/.test(dr().textContent), 'the brief shows strengths and questions');
  ok(!/<b>x<\/b>/.test(dr().innerHTML.replace(/&lt;b&gt;x&lt;\/b&gt;/g, '')), 'AI text is escaped, not injected as HTML');
  click(w, dr().querySelector('[data-act="ai-notes"]')); await tick(150);
  ok(calls.some(c => c[0] === 'fn:bdd-ai' && c[1].action === 'notes' && c[1].meeting_id === 'M9'), 'meeting notes are requested for that meeting');
  ok(/They discussed pricing/.test(dr().textContent) && /Stated only/.test(dr().textContent), 'the notes show, with what each claim rests on');

  // document requests
  click(w, dr().querySelector('[data-act="ai-requests"]')); await tick(150);
  ok(/Proposed: edit, then send to the startup/.test(dr().textContent) && dr().querySelector('[data-rq="title"]').value === 'GST returns', 'AI-suggested requests appear as editable proposals');
  setVal(w, dr().querySelector('[data-rq="title"]'), 'GST returns, last 12 months'); await tick(1100);
  ok(calls.some(c => c[0] === 'bdd_req_update' && c[1].p_id === 'Q1' && c[1].p_title === 'GST returns, last 12 months'), 'editing a proposal saves it');
  setVal(w, d.getElementById('rq-new-title'), 'Founder KYC'); click(w, dr().querySelector('[data-act="rq-add"]')); await tick(150);
  ok(calls.some(c => c[0] === 'bdd_req_add' && c[1].p_title === 'Founder KYC'), 'the team can add its own request');
  ok(/Send these 2 requests to the startup/.test(dr().textContent), 'the send button counts the proposals');
  click(w, dr().querySelector('[data-act="rq-approve"]')); await tick(200);
  ok(calls.some(c => c[0] === 'bdd_req_approve') && calls.some(c => c[0] === 'fn:notify-applicant' && c[1].kind === 'bdd_docs' && c[1].application_id === 'C1'), 'approving sends the requests and emails the startup');
  ok(/Sent to the startup/.test(dr().textContent) && /Not uploaded yet/.test(dr().textContent), 'sent requests show as not uploaded yet');
  tables.documents.push({ id: 'DC', application_id: 'C1', kind: 'bdd_requested', request_id: 'Q1', path: 'u/C1/bddreq-1-gst.pdf', file_name: 'gst.pdf', uploaded_by_staff: false });
  tables.bdd_doc_requests.find(r => r.id === 'Q1').applicant_note = 'Return for March is pending';
  click(w, dr().querySelector('[data-act="ai-requests"]')); await tick(200);
  ok(!!dr().querySelector('[data-file="u/C1/bddreq-1-gst.pdf"]') && /Return for March is pending/.test(dr().textContent), 'uploaded files and the startup\'s notes show against each request');

  // report draft: the newly uploaded file must be read first
  ok(dr().querySelector('[data-act="ai-report"]').disabled && /Read the remaining 1 document/.test(dr().textContent), 'a file uploaded after reading blocks the report until it is read');
  click(w, dr().querySelector('[data-act="ai-digest"]')); await tick(200);
  click(w, dr().querySelector('[data-act="ai-report"]')); await tick(200);
  ok(/AI-drafted BDD report/.test(dr().textContent) && /AI-generated draft/.test(dr().textContent), 'the draft is labelled AI-generated');
  ok(d.getElementById('ai-total').textContent === '60' && d.getElementById('ai-tier').textContent === 'C', 'score and tier show');
  ok(/tier C \(60\/100\)/.test(dr().querySelector('.ai-flag').textContent), 'the consistency warning is shown');
  const sc0 = dr().querySelector('[data-ai="scores.0.score"]');
  ok(sc0 && sc0.max === '15' && sc0.value === '9', 'each score is limited to its maximum');
  setVal(w, sc0, '99'); await tick(30);
  ok(sc0.value === '15' && d.getElementById('ai-total').textContent === String(60 - 9 + 15), 'a score above its maximum is capped and the total updates at once');
  setVal(w, dr().querySelector('[data-ai="scores.3.score"]'), '15'); await tick(30);
  ok(d.getElementById('ai-total').textContent === '72' && d.getElementById('ai-tier').textContent === 'B', 'raising scores moves the tier');
  setVal(w, dr().querySelector('[data-ai="story"]'), 'Edited story'); await tick(1500);
  const sv = calls.filter(c => c[0] === 'bdd_ai_save');
  ok(sv.length >= 1 && sv[sv.length - 1][1].p_report.story === 'Edited story' && sv[sv.length - 1][1].p_report.scores[0].score === 15, 'edits are saved automatically with the new scores');
  setVal(w, dr().querySelector('[data-ai="pending_verification"]'), 'Site visit\nBank statement check'); await tick(1500);
  ok(calls.filter(c => c[0] === 'bdd_ai_save').pop()[1].p_report.pending_verification.length === 2, 'list fields are saved one item per line');
  click(w, dr().querySelector('[data-act="ai-print"]')); await tick(30);
  ok(opened && /AI-generated draft/.test(opened.html) && /Edited story/.test(opened.html) && /Fund evaluation matrix/.test(opened.html) && /Still to be verified/.test(opened.html), 'the printable report carries the AI label, the edits and the verification list');

  // submit for confirmation
  const sub = dr().querySelector('[data-act="ai-submit"]');
  ok(!!sub && dr().querySelector('[data-aisub="outcome"]').value === 'selected' && /A food processor/.test(dr().querySelector('[data-aisub="obs"]').value), 'the submit box is pre-filled from the draft');
  click(w, sub); await tick(60);
  ok(!calls.some(c => c[0] === 'bdd_ai_submit'), 'submitting without ticking that the report was read is blocked');
  setVal(w, dr().querySelector('[data-aisub="reviewed"]'), true, 'change');
  setVal(w, dr().querySelector('[data-aisub="amount"]'), '20,00,000');
  click(w, dr().querySelector('[data-act="ai-submit"]')); await tick(200);
  const sb2 = calls.find(c => c[0] === 'bdd_ai_submit');
  ok(sb2 && sb2[1].p_outcome === 'selected' && sb2[1].p_amount === 2000000 && sb2[1].p_reviewed === true && sb2[1].p_app === 'C1', 'the outcome, amount (parsed from 20,00,000) and the read-it confirmation are sent');
  ok(/Submitted for confirmation/.test(dr().textContent) && /AI-prepared report/.test(dr().textContent) && /Priya/.test(dr().textContent), 'afterwards it shows as submitted and AI-prepared, by the signed-in person');
  const acc = dr().querySelector('[data-act="bdd_accept"]');
  ok(acc && acc.disabled && /different team member/.test(dr().textContent), 'the person who prepared it cannot confirm it');
  ok(!dr().querySelector('[data-act="ai-report"]') || dr().querySelector('[data-act="ai-report"]').disabled === false, 'page still responsive');
  ok(dr().querySelector('[data-ai="story"]').disabled, 'the draft is locked while it waits for confirmation');
  ok(errors.length === 0, 'no script errors in the AI analyst: ' + errors.join(' | '));
}

// ================= APPLY PAGE: REQUESTED DOCUMENTS =================
console.log('Apply page: documents requested at BDD');
{
  const now = new Date().toISOString();
  const tables = {
    applications: [{ id: 'E1', applicant_id: 'u-e', applicant_email: 'e@x.in', status: 'submitted', fy: FY, app_no: 'SCST-2026-0012', legal_name: 'Eco Pack', applicant_name: 'Eco Owner', district: 'Erode', submitted_at: now, screening_result: 'selected', screened_at: now, ask_amount: 1, revenue_history: [], funds_raised: [], utilisation: [], milestones: [] }],
    founders: [], notifications: [{ application_id: 'E1', kind: 'screening', sent_at: now }],
    documents: [{ id: 'X1', application_id: 'E1', kind: 'bdd_requested', request_id: 'Q1', path: 'u-e/E1/bddreq-1-fs.pdf', file_name: 'fs.pdf', size_bytes: 2048, uploaded_by_staff: false }],
    bdd_doc_requests: [{ id: 'Q1', application_id: 'E1', title: 'Audited financials', detail: 'Last two years', status: 'approved', position: 1, applicant_note: null },
                       { id: 'Q2', application_id: 'E1', title: 'GST returns', detail: null, status: 'approved', position: 2, applicant_note: null },
                       { id: 'Q3', application_id: 'E1', title: 'Secret draft idea', detail: null, status: 'proposed', position: 3 }]
  };
  const calls = [];
  const rpc = async (name, args, t) => { calls.push([name, args]); if (name === 'open_detailed') return { data: { status: 'submitted', submitted_at: now, funding_required: 1, current_stage: 'MVP', revenue_prev_fy: 1, emp_male: 1, fund_use: [] }, error: null }; return { data: null, error: null }; };
  const mock = makeMock(tables, { user: { id: 'u-e', email: 'e@x.in' }, defaults: {}, rpc });
  const { w, d, errors } = await load('apply/index.html', mock);
  await tick(200);
  const panel = d.getElementById('req-panel');
  ok(!!panel && /Documents requested by StartupTN/.test(panel.textContent), 'the startup sees the documents requested');
  ok(/Audited financials/.test(panel.textContent) && /GST returns/.test(panel.textContent) && !/Secret draft idea/.test(panel.textContent), 'only approved requests are shown, not the team\'s proposals');
  ok(/1 still to upload/.test(panel.textContent), 'it says how many are still to upload');
  ok(!!panel.querySelector('[data-view="u-e/E1/bddreq-1-fs.pdf"]') && !!panel.querySelector('[data-rmreq="X1"]'), 'an uploaded file is listed with a remove button');
  const inputs = panel.querySelectorAll('input[type=file]');
  ok(inputs.length === 2 && inputs[1].dataset.reqdoc === 'Q2', 'each request has its own upload box');
  const f = new w.File(['%PDF'], 'gst.pdf', { type: 'application/pdf' });
  Object.defineProperty(inputs[1], 'files', { value: [f], configurable: true });
  inputs[1].dispatchEvent(new w.Event('change', { bubbles: true })); await tick(200);
  const ins = tables.documents.find(x => x.file_name === 'gst.pdf');
  ok(ins && ins.kind === 'bdd_requested' && ins.request_id === 'Q2' && ins.application_id === 'E1', 'the upload is saved against that request');
  ok(/All uploaded/.test(d.getElementById('req-panel').textContent), 'the banner updates once everything is uploaded');
  const note = d.querySelector('[data-rqnote="Q2"]');
  setVal(w, note, 'Will send the March return next week', 'change'); await tick(100);
  ok(calls.some(c => c[0] === 'bdd_req_reply' && c[1].p_id === 'Q2' && /March/.test(c[1].p_note)), 'a note to the fund team is saved');
  click(w, d.querySelector('[data-rmreq="X1"]')); await tick(100);
  ok(!tables.documents.some(x => x.id === 'X1') && /1 still to upload/.test(d.getElementById('req-panel').textContent), 'removing a file reopens that request');
  ok(errors.length === 0, 'no script errors on the requested-documents panel: ' + errors.join(' | '));
}
// no requests, no panel
{
  const now = new Date().toISOString();
  const tables = { applications: [{ id: 'E2', applicant_id: 'u-e', applicant_email: 'e@x.in', status: 'submitted', fy: FY, app_no: 'SCST-2026-0013', legal_name: 'Eco Pack', applicant_name: 'Eco Owner', district: 'Erode', submitted_at: now, ask_amount: 1, revenue_history: [], funds_raised: [], utilisation: [], milestones: [] }], founders: [], notifications: [], documents: [], bdd_doc_requests: [] };
  const mock = makeMock(tables, { user: { id: 'u-e', email: 'e@x.in' }, defaults: {}, rpc: async () => ({ data: null, error: null }) });
  const { d } = await load('apply/index.html', mock); await tick(200);
  ok(!d.getElementById('req-panel'), 'no requested-documents panel when nothing has been requested');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
