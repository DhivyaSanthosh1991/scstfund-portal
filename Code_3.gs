/**
 * TN SC/ST Startup Fund: application tracker.
 * Pulls submitted applications from the portal into two tabs: "Applications" and "Founders".
 * Setup (once): see sheets/README in the portal repo, or the steps given in chat.
 */
const ENDPOINT = 'https://xysqzvbyobxtqejvqjgu.supabase.co/functions/v1/export-applications';
const APP_TAB = 'Applications';
const FOUNDER_TAB = 'Founders';

const STAGE_LABEL = {
  screening: 'Screening', detailed: 'Detailed application', detailed_review: 'Detailed review',
  bdd: 'BDD', ic: 'IC', psc: 'PSC', term_sheet: 'Term sheet', dd: 'LDD & FDD', ssha: 'SSHA', funded: 'Funded'
};
const STATUS_LABEL = { active: 'Active', rejected: 'Rejected', msme: 'Referred to MSME', declined: 'Declined', funded: 'Funded' };

const APP_COLS = [
  ['Application no.', a => a.app_no],
  ['Financial year', a => a.fy],
  ['Stage', a => STAGE_LABEL[a.stage] || a.stage || ''],
  ['Status', a => STATUS_LABEL[a.status] || a.status || ''],
  ['In stage since', a => d_(a.stage_since)],
  ['Startup', a => a.startup],
  ['Entity type', a => a.entity_type],
  ['Incorporation date', a => d_(a.incorporation_date)],
  ['CIN / registration no.', a => a.cin],
  ['District', a => a.district],
  ['Applicant', a => a.applicant],
  ['Mobile', a => a.mobile],
  ['Email', a => a.email],
  ['SC/ST equity %', a => a.scst_equity_pct],
  ['Funding asked (₹)', a => a.ask_amount],
  ['Founders', a => (a.founders || []).map(f => f.name + ' (' + f.community + ', ' + f.equity_pct + '%)').join('; ')],
  ['Documents', a => a.docs_count],
  ['Submitted on', a => d_(a.submitted_at)],
  ['Screening result', a => a.screening_result ? (a.screening_result === 'selected' ? 'Selected' : 'Rejected') : ''],
  ['Screened on', a => d_(a.screened_at)],
  ['Note to applicant', a => a.screening_note],
  ['Email sent on', a => d_(a.screening_email_sent_at)],
  ['Closed reason', a => a.closed_reason]
];
const FOUNDER_COLS = ['Application no.', 'Startup', 'Founder', 'Community', 'Equity %', 'Management control', 'Certificate uploaded'];

function d_(v) { return v ? Utilities.formatDate(new Date(v), 'Asia/Kolkata', 'dd-MMM-yyyy') : ''; }
function text_(v) { return v == null ? '' : v; }

function syncApplications() {
  const token = PropertiesService.getScriptProperties().getProperty('EXPORT_TOKEN');
  if (!token) throw new Error('Add EXPORT_TOKEN under Project Settings > Script properties.');
  const res = UrlFetchApp.fetch(ENDPOINT, { method: 'get', headers: { 'x-export-token': token }, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('Portal returned ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  const data = JSON.parse(res.getContentText());
  const apps = data.applications || [];

  const appRows = apps.map(a => APP_COLS.map(c => text_(c[1](a))));
  write_(APP_TAB, APP_COLS.map(c => c[0]), appRows);

  const fRows = [];
  apps.forEach(a => (a.founders || []).forEach(f =>
    fRows.push([a.app_no, a.startup, f.name, f.community, f.equity_pct, f.has_control ? 'Yes' : 'No', f.certificate ? 'Yes' : 'No'])));
  write_(FOUNDER_TAB, FOUNDER_COLS, fRows);

  const sh = SpreadsheetApp.getActive().getSheetByName(APP_TAB);
  sh.getRange('Z1').setValue('Last refreshed: ' + Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd-MMM-yyyy HH:mm') + ' IST').setFontColor('#666666');
}

function write_(name, header, rows) {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clearContents();
  sh.getRange(1, 1, 1, header.length).setValues([header])
    .setFontWeight('bold').setBackground('#1B2A5C').setFontColor('#FFFFFF').setWrap(true).setVerticalAlignment('middle');
  if (rows.length) sh.getRange(2, 1, rows.length, header.length).setValues(rows);
  sh.setFrozenRows(1);
  sh.setFrozenColumns(name === APP_TAB ? 1 : 0);
  if (!sh.getFilter() && rows.length) sh.getRange(1, 1, rows.length + 1, header.length).createFilter();
  sh.autoResizeColumns(1, header.length);
  for (let c = 1; c <= header.length; c++) if (sh.getColumnWidth(c) > 320) sh.setColumnWidth(c, 320);
}

/** Run once: refresh every 15 minutes. */
function createTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncApplications').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('syncApplications').timeBased().everyMinutes(15).create();
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Fund portal').addItem('Refresh now', 'syncApplications').addToUi();
}
