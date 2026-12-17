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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
