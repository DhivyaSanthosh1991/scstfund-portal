import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

// BDD meetings on Zoom.
//   POST {action:"create",     application_id, starts_at, duration_min, topic?, extra_emails?}   -> creates the Zoom meeting, saves it, emails the invitation
//   POST {action:"transcript", meeting_id}                                                      -> fetches the transcript from Zoom now
//   POST {action:"cancel",     meeting_id}                                                      -> cancels the meeting
//   POST ?hook=zoom                                                                              -> Zoom webhook (recording.transcript_completed): saves the transcript automatically
// Callers: signed-in fund-team members, or the BDD partner assigned to that startup (checked in the database).
// Secrets: ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET, ZOOM_HOST_EMAIL, ZOOM_WEBHOOK_SECRET (for the webhook),
//          SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (+ optional SMTP_FROM_NAME).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_TRANSCRIPT = 600_000;

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// ---------- Zoom ----------
class NotConfigured extends Error {}
async function zoomToken(): Promise<string> {
  const acc = Deno.env.get("ZOOM_ACCOUNT_ID"), id = Deno.env.get("ZOOM_CLIENT_ID"), sec = Deno.env.get("ZOOM_CLIENT_SECRET");
  if (!acc || !id || !sec) throw new NotConfigured("Zoom is not set up yet");
  const r = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(acc)}`, {
    method: "POST", headers: { Authorization: "Basic " + btoa(`${id}:${sec}`) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    console.error("zoom token", r.status, j?.reason || j?.error);
    throw new Error("Zoom refused the sign-in. Check the Zoom account ID, client ID and client secret.");
  }
  return j.access_token as string;
}
async function zoomCreate(tok: string, topic: string, startsAt: Date, minutes: number) {
  const host = Deno.env.get("ZOOM_HOST_EMAIL");
  if (!host) throw new NotConfigured("Zoom host is not set up yet");
  const r = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(host)}/meetings`, {
    method: "POST",
    headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      topic, type: 2, start_time: startsAt.toISOString().replace(/\.\d{3}Z$/, "Z"), duration: minutes, timezone: "Asia/Kolkata",
      settings: { auto_recording: "cloud", join_before_host: false, waiting_room: true, mute_upon_entry: true, approval_type: 2, audio: "both" },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("zoom create", r.status, j?.code, j?.message);
    throw new Error(j?.message ? `Zoom could not create the meeting: ${j.message}` : "Zoom could not create the meeting.");
  }
  return { id: String(j.id), join_url: String(j.join_url) };
}
async function zoomCancel(tok: string, id: string) {
  const r = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(id)}?schedule_for_reminder=false`, { method: "DELETE", headers: { Authorization: `Bearer ${tok}` } });
  if (!r.ok && r.status !== 404) {
    const j = await r.json().catch(() => ({}));
    console.error("zoom cancel", r.status, j?.code);
    throw new Error("Zoom could not cancel the meeting.");
  }
}
function vttToText(vtt: string): string {
  const out: string[] = [];
  for (const block of vtt.replace(/\r/g, "").split(/\n\n+/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => /-->/.test(l));
    if (ti < 0) continue;
    const m = lines[ti].match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})/);
    const stamp = m ? `${(m[1] || "0").padStart(2, "0")}:${m[2]}:${m[3]}` : "";
    const text = lines.slice(ti + 1).join(" ");
    if (text) out.push(`[${stamp}] ${text}`);
  }
  return out.join("\n");
}
// Returns the transcript text, "waiting" (not produced yet) or "none" (this meeting has no transcript file).
async function zoomTranscript(zoomId: string, downloadToken?: string, tok?: string): Promise<string | "waiting" | "none"> {
  let token = tok;
  let files: Array<Record<string, string>> = [];
  try {
    token = token || await zoomToken();
    const r = await fetch(`https://api.zoom.us/v2/meetings/${encodeURIComponent(zoomId)}/recordings`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.status === 404) return "waiting";
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error("zoom recordings", r.status, j?.code); if (!downloadToken) throw new Error("Zoom could not list the recording."); }
    files = j.recording_files || [];
  } catch (e) {
    if (e instanceof NotConfigured || !downloadToken) throw e;
  }
  const f = files.find((x) => x.file_type === "TRANSCRIPT" || x.recording_type === "audio_transcript");
  if (!f) return files.length ? "none" : "waiting";
  if (f.status && f.status !== "completed") return "waiting";
  const urls: Array<[string, Record<string, string>]> = [];
  if (token) urls.push([f.download_url, { Authorization: `Bearer ${token}` }]);
  if (downloadToken) urls.push([f.download_url + (f.download_url.includes("?") ? "&" : "?") + "access_token=" + encodeURIComponent(downloadToken), {}]);
  for (const [u, h] of urls) {
    const d = await fetch(u, { headers: h });
    if (d.ok) return vttToText(await d.text()).slice(0, MAX_TRANSCRIPT) || "none";
    console.error("zoom download", d.status);
  }
  throw new Error("Zoom would not release the transcript file.");
}
async function saveTranscript(meetingId: string, r: string) {
  if (r === "waiting") { await admin.from("bdd_meetings").update({ transcript_status: "waiting" }).eq("id", meetingId).neq("transcript_status", "ready"); return "waiting"; }
  if (r === "none") { await admin.from("bdd_meetings").update({ transcript_status: "unavailable" }).eq("id", meetingId).neq("transcript_status", "ready"); return "unavailable"; }
  await admin.from("bdd_meetings").update({ transcript_text: r, transcript_status: "ready", transcript_at: new Date().toISOString(), status: "held" }).eq("id", meetingId);
  return "ready";
}

// ---------- Email ----------
async function sendInvite(args: { to: string[]; subject: string; lines: string[]; start: Date; minutes: number; joinUrl: string; uid: string }): Promise<boolean> {
  const host = Deno.env.get("SMTP_HOST"), user = Deno.env.get("SMTP_USER"), pass = Deno.env.get("SMTP_PASS");
  const port = Number(Deno.env.get("SMTP_PORT") || "465");
  if (!host || !user || !pass || !args.to.length) return false;
  const fromName = Deno.env.get("SMTP_FROM_NAME") || "TN SC/ST Startup Fund";
  const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const end = new Date(args.start.getTime() + args.minutes * 60000);
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//StartupTN//SCST Fund//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${args.uid}@scstfund`,
    `DTSTAMP:${fmt(new Date())}`, `DTSTART:${fmt(args.start)}`, `DTEND:${fmt(end)}`, `SUMMARY:${args.subject.replace(/[\r\n,;]/g, " ")}`,
    `LOCATION:${args.joinUrl}`, `DESCRIPTION:Join: ${args.joinUrl}`, `ORGANIZER;CN=${fromName}:mailto:${user}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
  try {
    const tx = nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } });
    await tx.sendMail({
      from: `"${fromName}" <${user}>`, to: args.to, replyTo: user, subject: args.subject,
      text: args.lines.join("\n"),
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1b2430">${args.lines.map((l) => (l === "" ? "<br>" : `<div>${esc(l)}</div>`)).join("")}</div>`,
      icalEvent: { method: "REQUEST", content: ics },
    });
    return true;
  } catch (e) {
    console.error("smtp", (e as Error).message);
    return false;
  }
}

// ---------- Webhook ----------
async function hmacHex(key: string, msg: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function webhook(req: Request): Promise<Response> {
  const secret = Deno.env.get("ZOOM_WEBHOOK_SECRET");
  if (!secret) return json({ error: "Webhook is not set up." }, 503);
  const raw = await req.text();
  let body: any = {};
  try { body = JSON.parse(raw); } catch { return json({ error: "Bad request." }, 400); }
  if (body.event === "endpoint.url_validation") {
    const plain = String(body.payload?.plainToken || "");
    return json({ plainToken: plain, encryptedToken: await hmacHex(secret, plain) });
  }
  const ts = req.headers.get("x-zm-request-timestamp") || "";
  const sig = req.headers.get("x-zm-signature") || "";
  const expect = "v0=" + await hmacHex(secret, `v0:${ts}:${raw}`);
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 600;
  if (!fresh || sig.length !== expect.length || sig !== expect) return json({ error: "Invalid signature." }, 401);
  if (body.event === "recording.transcript_completed" || body.event === "recording.completed") {
    const o = body.payload?.object || {};
    const zid = String(o.id || "");
    const { data: m } = await admin.from("bdd_meetings").select("id, transcript_status").eq("zoom_meeting_id", zid).maybeSingle();
    if (m && m.transcript_status !== "ready") {
      try {
        const r = await zoomTranscript(zid, body.download_token || o.download_token);
        await saveTranscript(m.id, r === "none" && body.event === "recording.completed" ? "waiting" : r);
      } catch (e) { console.error("webhook transcript", (e as Error).message); }
    }
  }
  return json({ ok: true });
}

// ---------- Main ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (new URL(req.url).searchParams.get("hook") === "zoom") return webhook(req);

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(token);
  if (!u?.user) return json({ error: "Sign in again." }, 401);
  const uid = u.user.id;

  let b: Record<string, any> = {};
  try { b = await req.json(); } catch { return json({ error: "Bad request." }, 400); }

  try {
    if (b.action === "create") {
      const app = String(b.application_id || "");
      const { data: may } = await admin.rpc("bdd_may_manage", { p_user: uid, p_app: app });
      if (!may) return json({ error: "You are not assigned to this startup." }, 403);
      const { data: rv } = await admin.from("reviews").select("stage,status").eq("application_id", app).maybeSingle();
      if (!rv || rv.stage !== "bdd" || rv.status !== "active") return json({ error: "This startup is not at the BDD step." }, 400);
      const start = new Date(String(b.starts_at || ""));
      const minutes = Number(b.duration_min || 60);
      if (isNaN(start.getTime()) || start.getTime() < Date.now() - 5 * 60000) return json({ error: "Choose a date and time in the future." }, 400);
      if (!Number.isInteger(minutes) || minutes < 15 || minutes > 480) return json({ error: "Duration must be between 15 and 480 minutes." }, 400);

      const { data: a } = await admin.from("applications").select("app_no, legal_name, applicant_name, applicant_email").eq("id", app).maybeSingle();
      if (!a) return json({ error: "Startup not found." }, 404);
      const { data: founders } = await admin.from("founders").select("email").eq("application_id", app);
      const { data: sp } = await admin.from("staff").select("full_name, email").eq("user_id", uid).maybeSingle();
      const topic = (String(b.topic || "").trim() || `BDD discussion: ${a.legal_name}`).slice(0, 200);

      const emails = new Set<string>();
      for (const e of [a.applicant_email, ...(founders || []).map((f) => f.email), may === "partner" ? sp?.email : null, ...(Array.isArray(b.extra_emails) ? b.extra_emails : [])]) {
        const v = String(e || "").trim().toLowerCase();
        if (EMAIL.test(v) && v.length < 200) emails.add(v);
      }

      const tok = await zoomToken();
      const z = await zoomCreate(tok, topic, start, minutes);
      const { data: row, error: ie } = await admin.from("bdd_meetings").insert({
        application_id: app, partner_id: may === "partner" ? uid : null, topic, starts_at: start.toISOString(), duration_min: minutes,
        zoom_meeting_id: z.id, join_url: z.join_url, invited_emails: [...emails], created_by: uid,
        transcript_status: "none",
      }).select("id").single();
      if (ie || !row) {
        console.error("insert meeting", ie?.message);
        try { await zoomCancel(tok, z.id); } catch { /* best effort */ }
        return json({ error: "The meeting could not be saved." }, 500);
      }
      const when = start.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
      const emailed = await sendInvite({
        to: [...emails], subject: `TN SC/ST Startup Fund: ${topic}`, start, minutes, joinUrl: z.join_url, uid: row.id,
        lines: [
          "Dear all,", "",
          `You are invited to a business due diligence discussion for ${a.legal_name} (${a.app_no}), as part of the TN SC/ST Startup Fund process.`, "",
          `When: ${when} IST (${minutes} minutes)`, `Join on Zoom: ${z.join_url}`, "",
          "The meeting will be recorded and transcribed so that the discussion can be reviewed by the fund team.", "",
          "Regards,", "TN SC/ST Startup Fund team", "StartupTN",
        ],
      });
      return json({ ok: true, meeting_id: row.id, join_url: z.join_url, emailed, invited: emails.size });
    }

    if (b.action === "transcript" || b.action === "cancel") {
      const { data: m } = await admin.from("bdd_meetings").select("id, application_id, zoom_meeting_id, status, transcript_status").eq("id", String(b.meeting_id || "")).maybeSingle();
      if (!m) return json({ error: "Meeting not found." }, 404);
      const { data: may } = await admin.rpc("bdd_may_manage", { p_user: uid, p_app: m.application_id });
      if (!may) return json({ error: "You are not assigned to this startup." }, 403);
      if (b.action === "cancel") {
        if (m.status !== "scheduled") return json({ error: "Only a scheduled meeting can be cancelled." }, 400);
        if (m.zoom_meeting_id) await zoomCancel(await zoomToken(), m.zoom_meeting_id);
        await admin.from("bdd_meetings").update({ status: "cancelled" }).eq("id", m.id);
        return json({ ok: true });
      }
      if (m.transcript_status === "ready") return json({ ok: true, transcript: "ready" });
      if (!m.zoom_meeting_id) return json({ error: "This meeting has no Zoom id." }, 400);
      const r = await zoomTranscript(m.zoom_meeting_id);
      return json({ ok: true, transcript: await saveTranscript(m.id, r) });
    }
    return json({ error: "Bad request." }, 400);
  } catch (e) {
    if (e instanceof NotConfigured) return json({ error: "Zoom is not connected yet. Ask the admin to finish the Zoom setup.", code: "zoom_not_configured" }, 503);
    console.error("bdd-meeting", (e as Error).message);
    return json({ error: (e as Error).message || "Something went wrong." }, 502);
  }
});
