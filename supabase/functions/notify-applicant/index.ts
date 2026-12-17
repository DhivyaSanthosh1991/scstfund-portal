import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

// Sends the screening result (selected / rejected) to the applicant.
// Called from the review page when a fund-team member clicks "Send email".
// Secrets: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (+ optional SMTP_FROM_NAME, SITE_URL).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  // 1. Only signed-in fund-team members may send.
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(token);
  if (!u?.user) return json({ error: "Sign in again." }, 401);
  const { data: staff } = await admin.from("staff").select("user_id, role").eq("user_id", u.user.id).maybeSingle();
  if (!staff || staff.role === "bdd_partner") return json({ error: "Only the fund team can send this email." }, 403);

  let body: { application_id?: string; kind?: string } = {};
  try { body = await req.json(); } catch { /* handled below */ }
  if (!body.application_id || body.kind !== "screening") return json({ error: "Bad request." }, 400);

  const { data: a } = await admin
    .from("applications")
    .select("id, app_no, applicant_name, applicant_email, legal_name, screening_result, screening_note")
    .eq("id", body.application_id).maybeSingle();
  if (!a || !a.screening_result) return json({ error: "No screening decision has been recorded for this application." }, 400);
  if (!a.applicant_email) return json({ error: "This application has no email address." }, 400);

  // 2. SMTP settings.
  const host = Deno.env.get("SMTP_HOST"), user = Deno.env.get("SMTP_USER"), pass = Deno.env.get("SMTP_PASS");
  const port = Number(Deno.env.get("SMTP_PORT") || "465");
  if (!host || !user || !pass) return json({ error: "Email sending is not set up yet. Add the SMTP secrets to the notify-applicant function." }, 500);
  const site = (Deno.env.get("SITE_URL") || "https://scstfund-portal.netlify.app").replace(/\/$/, "");
  const fromName = Deno.env.get("SMTP_FROM_NAME") || "TN SC/ST Startup Fund";

  // 3. Compose.
  const name = a.applicant_name || "Applicant";
  const note = a.screening_note || "";
  const selected = a.screening_result === "selected";
  const subject = selected
    ? `TN SC/ST Startup Fund: ${a.app_no} selected for the next stage`
    : `TN SC/ST Startup Fund: update on application ${a.app_no}`;
  const lines: string[] = [`Dear ${name},`, ""];
  if (selected) {
    lines.push(
      `Thank you for applying to the TN SC/ST Startup Fund. After screening, your application ${a.app_no} for ${a.legal_name} has been selected for the next stage.`,
      "",
      "Next step: please complete the detailed application form.",
      `1. Open ${site}/apply/`,
      `2. Sign in with this email address (${a.applicant_email}). We will email you a 6-digit code.`,
      "3. Your detailed application form opens on that page. It has five sections (founders and product, finances and team, go-to-market, fund requirement, review and submit). Your answers save automatically, so you can stop and continue later.",
      "4. Submit the form once every section is complete.",
    );
  } else {
    lines.push(
      `Thank you for applying to the TN SC/ST Startup Fund. After screening, we are unable to take your application ${a.app_no} for ${a.legal_name} forward.`,
    );
  }
  if (note) lines.push("", "Note from the fund team:", note);
  if (!selected) lines.push("", "You are welcome to apply again in a later financial year.");
  lines.push("", "Regards,", "TN SC/ST Startup Fund team", "StartupTN", user);
  const text = lines.join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1b2430">${
    lines.map((l) => (l === "" ? "<br>" : `<div>${esc(l)}</div>`)).join("")}</div>`;

  // 4. Send.
  try {
    const tx = nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
    await tx.sendMail({ from: `"${fromName}" <${user}>`, to: a.applicant_email, replyTo: user, subject, text, html });
  } catch (e) {
    console.error("smtp", (e as Error).message);
    return json({ error: "The email could not be sent. Check the SMTP settings (host, port, app password) and try again." }, 502);
  }

  // 5. Record it so the applicant page can show the result and the team can see it was sent.
  await admin.from("notifications").insert({
    application_id: a.id, kind: "screening", to_email: a.applicant_email, subject, sent_by: u.user.id,
  });
  return json({ ok: true, to: a.applicant_email });
});
