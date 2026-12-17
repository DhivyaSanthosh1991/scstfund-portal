import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Read-only export for the Google Sheet (an Apps Script calls this every 15 minutes).
// Guarded by a shared secret in the x-export-token header. Secret: EXPORT_TOKEN.
// Returns every submitted application with its review record (all phases), the detailed
// application, founders, the team list (to turn ids into names) and the latest audit entries.

const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const one = <T>(v: T | T[] | null): T | null => (Array.isArray(v) ? v[0] ?? null : v);
const AUDIT_LIMIT = 2000;

Deno.serve(async (req) => {
  const secret = Deno.env.get("EXPORT_TOKEN");
  if (!secret || secret.length < 20) return json({ error: "Export is not set up." }, 503);
  if (!same(req.headers.get("x-export-token") || "", secret)) return json({ error: "Not allowed." }, 401);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const [apps, staffRes, auditRes, bddAssign, bddMeet, bddRep] = await Promise.all([
    admin.from("applications")
      .select("*, founders(*), documents(kind, uploaded_by_staff), reviews(*), notifications(kind, to_email, sent_at), detailed_applications(*)")
      .eq("status", "submitted").order("submitted_at", { ascending: true }),
    admin.from("staff").select("user_id, full_name, email, role"),
    admin.from("audit_log").select("at, actor_name, actor_email, actor_role, action, summary, app_no, startup, details")
      .order("at", { ascending: false }).limit(AUDIT_LIMIT),
    admin.from("bdd_assignments").select("application_id, partner_id, assigned_at, active"),
    admin.from("bdd_meetings").select("application_id, starts_at, status, transcript_status, join_url").order("starts_at", { ascending: true }),
    admin.from("bdd_reports").select("application_id, partner_id, outcome, recommended_amount, observations, status, submitted_at, decision, decision_note, decided_at"),
  ]);
  if (apps.error) { console.error("export", apps.error.message); return json({ error: "Could not read applications." }, 500); }

  const staff: Record<string, string> = {};
  (staffRes.data || []).forEach((s: { user_id: string; full_name: string | null; email: string }) => { staff[s.user_id] = s.full_name || s.email; });

  const byApp = <T extends { application_id: string }>(rows: T[] | null) => {
    const m: Record<string, T[]> = {};
    (rows || []).forEach((x) => { (m[x.application_id] ||= []).push(x); });
    return m;
  };
  const assignBy = byApp(bddAssign.data), meetBy = byApp(bddMeet.data), repBy = byApp(bddRep.data);

  const applications = (apps.data || []).map((a) => {
    const r = one(a.reviews) || {};
    const d = one(a.detailed_applications);
    const founders = [...(a.founders || [])].sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
    const scst = founders.filter((f) => f.community === "SC" || f.community === "ST").reduce((s, f) => s + Number(f.equity_pct || 0), 0);
    const mails = (a.notifications || []).filter((n: { kind: string }) => n.kind === "screening")
      .sort((x: { sent_at: string }, y: { sent_at: string }) => String(y.sent_at).localeCompare(String(x.sent_at)));
    const submitted = d && d.status === "submitted";
    return {
      app_no: a.app_no, fy: a.fy, submitted_at: a.submitted_at,
      stage: r.stage ?? null, status: r.status ?? null, stage_since: r.stage_since ?? null,
      closed_reason: r.closed_reason ?? null, closed_at_step: r.closed_at_step ?? null, closed_at: r.closed_at ?? null,
      review_data: r.data ?? {},
      screening_result: a.screening_result, screening_note: a.screening_note, screened_at: a.screened_at,
      screened_by_name: a.screened_by ? staff[a.screened_by] ?? null : null,
      screening_email_sent_at: mails[0]?.sent_at ?? null,
      startup: a.legal_name, brand: a.brand_name ?? null, entity_type: a.entity_type, incorporation_date: a.incorporation_date,
      cin: a.cin, district: a.district, address: a.address, pincode: a.pincode,
      applicant: a.applicant_name, mobile: a.mobile, email: a.applicant_email,
      ask_amount: a.ask_amount, scst_equity_pct: scst,
      docs_count: (a.documents || []).filter((x: { uploaded_by_staff: boolean }) => !x.uploaded_by_staff).length,
      founders: founders.map((f) => ({
        name: f.full_name, community: f.community, equity_pct: f.equity_pct, has_control: !!f.has_control, certificate: !!f.cert_path,
      })),
      // A draft is private to the startup, so only its status is exported until it is submitted.
      detailed: d ? (submitted ? d : { status: d.status }) : null,
      bdd: {
        partners: (assignBy[a.id] || []).filter((x) => x.active).map((x) => staff[x.partner_id] ?? null).filter(Boolean),
        meetings: (meetBy[a.id] || []).map((m) => ({ starts_at: m.starts_at, status: m.status, transcript: m.transcript_status })),
        report: (() => {
          const x = (repBy[a.id] || [])[0];
          return x ? {
            partner: x.partner_id ? staff[x.partner_id] ?? null : null, outcome: x.outcome, recommended_amount: x.recommended_amount,
            observations: x.observations, status: x.status, submitted_at: x.submitted_at, decision: x.decision, decision_note: x.decision_note, decided_at: x.decided_at,
          } : null;
        })(),
      },
    };
  });
  return json({ generated_at: new Date().toISOString(), staff, applications, audit: auditRes.data || [] });
});
