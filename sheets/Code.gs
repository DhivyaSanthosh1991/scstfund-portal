/**
 * TN SC/ST Startup Fund: application tracker for Google Sheets.
 * Copies the portal's data into one tab per phase, plus a summary, the founders and the audit trail.
 * Setup (once): see "Google Sheet tracker" in the portal README.
 *
 * Tabs: Summary, Applications, 1 Screening, 2 Detailed application, 3 Detailed review, 4 BDD, 5 IC, 6 PSC,
 *       7 Term sheet, 8 LDD & FDD, 9 SSHA, 10 Fund release, Founders, Audit trail.
 */
const ENDPOINT = 'https://xysqzvbyobxtqejvqjgu.supabase.co/functions/v1/export-applications';
const TZ = 'Asia/Kolkata';
const RUPEE_FORMAT = '[>=10000000]##\\,##\\,##\\,##0;[>=100000]##\\,##\\,##0;##,##0';

const STEPS = ['screening', 'detailed', 'detailed_review', 'bdd', 'ic', 'psc', 'term_sheet', 'dd', 'ssha', 'funded'];
const STEP_NAME = {
  screening: 'Screening', detailed: 'Detailed application', detailed_review: 'Detailed review', bdd: 'BDD', ic: 'IC', psc: 'PSC',
  term_sheet: 'Term sheet', dd: 'LDD & FDD', ssha: 'SSHA', funded: 'Fund release'
};
const OUTCOME = { rejected: 'Rejected', msme: 'Referred to MSME', declined: 'Declined', funded: 'Funded' };
const ACTION_LABEL = {
  'application.submitted': 'Application submitted', 'detailed.submitted': 'Detailed form submitted',
  'screening.selected': 'Screening: selected', 'screening.rejected': 'Screening: rejected', 'stage.moved': 'Stage moved',
  'application.closed': 'Closed', 'application.reopened': 'Reopened', 'record.edited': 'Record edited',
  'document.attached': 'Document attached', 'document.removed': 'Document removed', 'document.viewed': 'Document opened',
  'email.sent': 'Email sent', 'staff.added': 'Team: added', 'staff.role_changed': 'Team: role changed', 'staff.removed': 'Team: removed'
};
const ROLE_LABEL = { admin: 'Admin', reviewer: 'Fund team', applicant: 'Applicant', system: 'System' };
const DD_STATUS = { progress: 'In progress', done: 'Completed' };

/* ---------- small helpers ---------- */
function d_(v) { return v ? Utilities.formatDate(new Date(v), TZ, 'dd-MMM-yyyy') : ''; }
function dt_(v) { return v ? Utilities.formatDate(new Date(v), TZ, 'dd-MMM-yyyy HH:mm') : ''; }
function t_(v) { return v == null ? '' : v; }
function yes_(v) { return v === true ? 'Yes' : v === false ? 'No' : ''; }
function g_(o, path) { return path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o); }
function money_(n) { return n == null || n === '' ? '' : Number(n); }

/* Where does this application stand in a given step? '' means it never reached it. */
function phaseState_(a, key) {
  const i = STEPS.indexOf(key), cur = STEPS.indexOf(a.stage);
  if (a.status === 'funded') return 'Completed';
  if (a.status === 'active') return i < cur ? 'Completed' : i === cur ? 'In progress' : '';
  const stop = STEPS.indexOf(a.closed_at_step || a.stage);
  return i < stop ? 'Completed' : i === stop ? (OUTCOME[a.status] || 'Closed') : '';
}

/* ---------- column sets ---------- */
const COMMON = [
  ['Application no.', a => a.app_no], ['Financial year', a => a.fy], ['Startup', a => a.startup], ['Applicant', a => a.applicant],
  ['Status in this phase', (a, r, k) => phaseState_(a, k)]
];
const CLOSED_COL = ['Reason if closed here', (a, r, k) => (a.status !== 'active' && a.status !== 'funded' && (a.closed_at_step || a.stage) === k ? t_(a.closed_reason) : '')];

const PHASES = [
  { tab: '1 Screening', key: 'screening', cols: [
    ['Email', a => a.email], ['Mobile', a => a.mobile], ['District', a => a.district], ['Entity type', a => a.entity_type],
    ['SC/ST equity %', a => a.scst_equity_pct], ['Funding asked (₹)', a => money_(a.ask_amount)], ['Submitted on', a => d_(a.submitted_at)],
    ['Certificates verified', (a, r) => yes_(g_(r, 'screening.certVerified'))], ['Equity verified', (a, r) => yes_(g_(r, 'screening.equityVerified'))],
    ['Control verified', (a, r) => yes_(g_(r, 'screening.controlVerified'))], ['Startup definition verified', (a, r) => yes_(g_(r, 'screening.startupVerified'))],
    ['Duplicate check done', (a, r) => yes_(g_(r, 'screening.dupChecked'))], ['Internal notes', (a, r) => t_(g_(r, 'screening.notes'))],
    ['Decision', a => (a.screening_result ? (a.screening_result === 'selected' ? 'Selected' : 'Rejected') : '')], ['Decided on', a => d_(a.screened_at)],
    ['Decided by', a => t_(a.screened_by_name)], ['Note to applicant', a => t_(a.screening_note)], ['Email sent on', a => d_(a.screening_email_sent_at)]
  ] },
  { tab: '2 Detailed application', key: 'detailed', cols: [
    ['Form status', a => (a.detailed ? (a.detailed.status === 'submitted' ? 'Submitted' : 'Draft in progress') : 'Not opened')],
    ['Submitted on', a => d_(a.detailed && a.detailed.submitted_at)],
    ['Woman founder', a => yes_(g_(a, 'detailed.woman_founder'))], ['Woman founder details', a => t_(g_(a, 'detailed.woman_founder_details'))],
    ['DPIIT registered', a => yes_(g_(a, 'detailed.dpiit'))], ['Founder profile', a => t_(g_(a, 'detailed.founder_profile'))],
    ['Product or service', a => t_(g_(a, 'detailed.product_description'))],
    ['Revenue, previous FY (₹)', a => money_(g_(a, 'detailed.revenue_prev_fy'))], ['Expenditure, previous FY (₹)', a => money_(g_(a, 'detailed.expenditure_prev_fy'))],
    ['Employees: male', a => t_(g_(a, 'detailed.emp_male'))], ['Employees: female', a => t_(g_(a, 'detailed.emp_female'))], ['Employees: transgender', a => t_(g_(a, 'detailed.emp_trans'))],
    ['Employees: total', a => (a.detailed && a.detailed.status === 'submitted' ? (Number(a.detailed.emp_male) || 0) + (Number(a.detailed.emp_female) || 0) + (Number(a.detailed.emp_trans) || 0) : '')],
    ['Founders\' initial investment (₹)', a => money_(g_(a, 'detailed.initial_investment'))],
    ['Government support received', a => yes_(g_(a, 'detailed.govt_support'))], ['Government support details', a => t_(g_(a, 'detailed.govt_support_details'))],
    ['Go-to-market strategy', a => t_(g_(a, 'detailed.gtm_strategy'))], ['Target customers', a => t_(g_(a, 'detailed.target_customers'))],
    ['Channels used today', a => t_(g_(a, 'detailed.lead_channels'))], ['Customers: total', a => t_(g_(a, 'detailed.customers_total'))],
    ['Customers: paying', a => t_(g_(a, 'detailed.customers_paying'))], ['Other customer details', a => t_(g_(a, 'detailed.customers_other'))],
    ['Market demand and validation', a => t_(g_(a, 'detailed.market_demand'))], ['18-month acquisition plan', a => t_(g_(a, 'detailed.acquisition_plan'))],
    ['Customer feedback', a => t_(g_(a, 'detailed.customer_feedback'))],
    ['Funding required, 18 months (₹)', a => money_(g_(a, 'detailed.funding_required'))], ['Current stage', a => t_(g_(a, 'detailed.current_stage'))],
    ['Milestones', a => t_(g_(a, 'detailed.milestones'))],
    ['Use of funds', a => ((g_(a, 'detailed.fund_use') || []).map(u => u.head + ': ₹' + Number(u.amount).toLocaleString('en-IN') + ' (' + (Number(a.detailed.funding_required) > 0 ? Math.round(Number(u.amount) / Number(a.detailed.funding_required) * 1000) / 10 : 0) + '%)').join('\n'))],
    ['Additional information', a => t_(g_(a, 'detailed.additional_info'))]
  ] },
  { tab: '3 Detailed review', key: 'detailed_review', cols: [
    ['Review notes', (a, r) => t_(g_(r, 'detailedReview.notes'))]
  ] },
  { tab: '4 BDD', key: 'bdd', cols: [
    ['BDD partner', (a, r) => t_((g_(a, 'bdd.report.partner')) || (g_(a, 'bdd.partners') || []).join(', ') || g_(r, 'bdd.partner'))],
    ['Partners assigned', a => (g_(a, 'bdd.partners') || []).join(', ')],
    ['Zoom meetings', a => (g_(a, 'bdd.meetings') || []).filter(m => m.status !== 'cancelled').length],
    ['Last meeting on', a => { const m = (g_(a, 'bdd.meetings') || []).filter(x => x.status !== 'cancelled'); return m.length ? d_(m[m.length - 1].starts_at) : ''; }],
    ['Transcripts saved', a => (g_(a, 'bdd.meetings') || []).filter(m => m.transcript === 'ready').length],
    ['Partner outcome', a => ({ selected: 'Selected', rejected: 'Rejected', deferred: 'Deferred' })[g_(a, 'bdd.report.outcome')] || ''],
    ['Report submitted on', a => d_(g_(a, 'bdd.report.submitted_at'))],
    ['Fund team decision', a => ({ accepted: 'Accepted, moved to IC', rejected: 'Rejected', returned: 'Sent back to partner' })[g_(a, 'bdd.report.decision')] || (g_(a, 'bdd.report.status') === 'submitted' ? 'Awaiting decision' : '')],
    ['Decision note', a => t_(g_(a, 'bdd.report.decision_note'))],
    ['IM received on', (a, r) => d_(g_(r, 'bdd.imReceivedOn'))],
    ['Funding recommended (₹)', (a, r) => money_(g_(a, 'bdd.report.recommended_amount') != null && g_(a, 'bdd.report.recommended_amount') !== '' ? g_(a, 'bdd.report.recommended_amount') : g_(r, 'bdd.recommendedAmount'))],
    ['Key observations', (a, r) => t_(g_(a, 'bdd.report.observations') || g_(r, 'bdd.observations'))]
  ] },
  { tab: '5 IC', key: 'ic', cols: [
    ['IC meeting date', (a, r) => d_(g_(r, 'ic.meetingDate'))], ['Discussed with startup', (a, r) => yes_(g_(r, 'ic.discussedWithStartup'))],
    ['IC remarks', (a, r) => t_(g_(r, 'ic.remarks'))], ['Decision', (a, r) => ({ psc: 'Recommended to PSC', rejected: 'Rejected' })[g_(r, 'ic.decision')] || '']
  ] },
  { tab: '6 PSC', key: 'psc', cols: [
    ['PSC meeting date', (a, r) => d_(g_(r, 'psc.meetingDate'))], ['Sanctioned amount (₹)', (a, r) => money_(g_(r, 'psc.approvedAmount'))],
    ['Discussed with startup', (a, r) => yes_(g_(r, 'psc.discussedWithStartup'))], ['PSC remarks and conditions', (a, r) => t_(g_(r, 'psc.remarks'))],
    ['Decision', (a, r) => ({ approved: 'Approved', rejected: 'Rejected' })[g_(r, 'psc.decision')] || '']
  ] },
  { tab: '7 Term sheet', key: 'term_sheet', cols: [
    ['LDD partner', (a, r) => t_(g_(r, 'termSheet.partner'))], ['Received on', (a, r) => d_(g_(r, 'termSheet.preparedOn'))],
    ['Shared with startup on', (a, r) => d_(g_(r, 'termSheet.sharedOn'))], ['Startup responded on', (a, r) => d_(g_(r, 'termSheet.respondedOn'))],
    ['Response', (a, r) => ({ accepted: 'Accepted', declined: 'Declined' })[g_(r, 'termSheet.response')] || ''], ['Notes', (a, r) => t_(g_(r, 'termSheet.notes'))]
  ] },
  { tab: '8 LDD & FDD', key: 'dd', cols: [
    ['Legal & audit partner', (a, r) => t_(g_(r, 'dd.partner'))], ['Started on', (a, r) => d_(g_(r, 'dd.startedOn'))],
    ['Legal due diligence', (a, r) => DD_STATUS[g_(r, 'dd.lddStatus')] || 'Not started'], ['Financial due diligence', (a, r) => DD_STATUS[g_(r, 'dd.fddStatus')] || 'Not started'],
    ['Key findings', (a, r) => t_(g_(r, 'dd.findings'))]
  ] },
  { tab: '9 SSHA', key: 'ssha', cols: [
    ['Shared with startup on', (a, r) => d_(g_(r, 'ssha.sharedOn'))], ['Signed on', (a, r) => d_(g_(r, 'ssha.signedOn'))],
    ['Documentation complete', (a, r) => yes_(g_(r, 'ssha.docsComplete'))], ['Notes', (a, r) => t_(g_(r, 'ssha.notes'))]
  ] },
  { tab: '10 Fund release', key: 'funded', cols: [
    ['Amount released (₹)', (a, r) => money_(g_(r, 'release.amount'))], ['Release date', (a, r) => d_(g_(r, 'release.date'))],
    ['Sanction order or transfer reference', (a, r) => t_(g_(r, 'release.reference'))], ['Notes', (a, r) => t_(g_(r, 'release.notes'))]
  ] }
];

const APP_COLS = [
  ['Application no.', a => a.app_no], ['Financial year', a => a.fy],
  ['Current step', a => (a.status === 'funded' ? 'Fund release' : STEP_NAME[a.stage] || a.stage || '')],
  ['Status', a => (a.status === 'active' ? 'Active' : OUTCOME[a.status] || a.status || '')],
  ['In step since', a => d_(a.stage_since)], ['Startup', a => a.startup], ['Entity type', a => a.entity_type],
  ['Incorporation date', a => d_(a.incorporation_date)], ['CIN / registration no.', a => a.cin], ['District', a => a.district],
  ['Applicant', a => a.applicant], ['Mobile', a => a.mobile], ['Email', a => a.email],
  ['SC/ST equity %', a => a.scst_equity_pct], ['Funding asked (₹)', a => money_(a.ask_amount)],
  ['Founders', a => (a.founders || []).map(f => f.name + ' (' + f.community + ', ' + f.equity_pct + '%)').join('; ')],
  ['Documents', a => a.docs_count], ['Submitted on', a => d_(a.submitted_at)],
  ['Screening result', a => (a.screening_result ? (a.screening_result === 'selected' ? 'Selected' : 'Rejected') : '')],
  ['Detailed form', a => (a.detailed ? (a.detailed.status === 'submitted' ? 'Submitted' : 'Draft in progress') : 'Not opened')],
  ['Funding required, 18 months (₹)', a => money_(g_(a, 'detailed.funding_required'))],
  ['Closed reason', a => t_(a.closed_reason)]
];
const FOUNDER_COLS = ['Application no.', 'Startup', 'Founder', 'Community', 'Equity %', 'Management control', 'Certificate uploaded'];
const AUDIT_COLS = ['When (IST)', 'Who', 'Role', 'Email', 'Action', 'Entry', 'Application no.', 'Startup', 'Details'];

/* ---------- main ---------- */
function syncApplications() {
  const token = PropertiesService.getScriptProperties().getProperty('EXPORT_TOKEN');
  if (!token) throw new Error('Add EXPORT_TOKEN under Project Settings > Script properties.');
  const res = UrlFetchApp.fetch(ENDPOINT, { method: 'get', headers: { 'x-export-token': token }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Portal returned ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  const data = JSON.parse(res.getContentText());
  const apps = data.applications || [];
  const staff = data.staff || {};

  // The review records hold people as ids; show names instead.
  apps.forEach(a => { a.review_data = a.review_data || {}; });

  write_('Summary', summaryHeader_(), summaryRows_(apps));
  write_('Applications', APP_COLS.map(c => c[0]), apps.map(a => APP_COLS.map(c => c[1](a))));

  PHASES.forEach(p => {
    const cols = COMMON.concat(p.cols, [CLOSED_COL]);
    const rows = apps.filter(a => phaseState_(a, p.key) !== '')
      .map(a => cols.map(c => c[1](a, a.review_data, p.key)));
    write_(p.tab, cols.map(c => c[0]), rows);
  });

  const fRows = [];
  apps.forEach(a => (a.founders || []).forEach(f =>
    fRows.push([a.app_no, a.startup, f.name, f.community, f.equity_pct, f.has_control ? 'Yes' : 'No', f.certificate ? 'Yes' : 'No'])));
  write_('Founders', FOUNDER_COLS, fRows);

  const aRows = (data.audit || []).map(e => {
    const d = e.details || {};
    const det = Array.isArray(d.changes) ? d.changes.map(c => c.field + ': ' + (c.from || 'empty') + ' -> ' + (c.to || 'empty')).join('; ') : (d.note || d.reason || '');
    return [dt_(e.at), t_(e.actor_name), ROLE_LABEL[e.actor_role] || t_(e.actor_role), t_(e.actor_email), ACTION_LABEL[e.action] || e.action, t_(e.summary), t_(e.app_no), t_(e.startup), det];
  });
  write_('Audit trail', AUDIT_COLS, aRows);

  const ss = SpreadsheetApp.getActive();
  const sum = ss.getSheetByName('Summary');
  sum.getRange(1, 20).setValue('Last refreshed: ' + Utilities.formatDate(new Date(), TZ, 'dd-MMM-yyyy HH:mm') + ' IST').setFontColor('#666666');
  const blank = ss.getSheetByName('Sheet1');
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
}

function summaryHeader_() {
  return ['Financial year', 'Submitted'].concat(STEPS.map(k => STEP_NAME[k] + ' (active)'), ['Funded', 'Rejected', 'Referred to MSME', 'Declined']);
}
function summaryRows_(apps) {
  const fys = Array.from(new Set(apps.map(a => a.fy))).sort();
  const row = (label, list) => [label, list.length].concat(
    STEPS.map(k => list.filter(a => a.status === 'active' && a.stage === k).length),
    ['funded', 'rejected', 'msme', 'declined'].map(s => list.filter(a => a.status === s).length));
  const rows = fys.map(fy => row(fy, apps.filter(a => a.fy === fy)));
  rows.push(row('All years', apps));
  return rows;
}

function write_(name, header, rows) {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getFilter()) sh.getFilter().remove();
  sh.clear();
  sh.getRange(1, 1, 1, header.length).setValues([header])
    .setFontWeight('bold').setBackground('#1B2A5C').setFontColor('#FFFFFF').setWrap(true).setVerticalAlignment('middle');
  if (rows.length) {
    const body = sh.getRange(2, 1, rows.length, header.length);
    body.setValues(rows).setVerticalAlignment('top');
    header.forEach((h, i) => { if (h.indexOf('₹') >= 0) sh.getRange(2, i + 1, rows.length, 1).setNumberFormat(RUPEE_FORMAT); });
  }
  sh.setFrozenRows(1);
  sh.setFrozenColumns(Math.min(name === 'Summary' ? 1 : 3, header.length));
  if (rows.length) sh.getRange(1, 1, rows.length + 1, header.length).createFilter();
  sh.autoResizeColumns(1, header.length);
  for (let c = 1; c <= header.length; c++) if (sh.getColumnWidth(c) > 320) sh.setColumnWidth(c, 320);
  if (rows.length) sh.getRange(2, 1, rows.length, header.length).setWrap(true);
}

/** Run once: refresh every 15 minutes. */
function createTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncApplications').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncApplications').timeBased().everyMinutes(15).create();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Fund portal').addItem('Refresh now', 'syncApplications').addToUi();
}
