import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// BDD meetings on Google Meet (created through Google Calendar, so Google also sends the invitations).
//   POST {action:"create",     application_id, starts_at, duration_min, topic?, extra_emails?}   -> creates the Calendar event with a Meet link, turns on auto record + transcript, saves it
//   POST {action:"transcript", meeting_id}                                                      -> fetches the transcript from Google Meet now
//   POST {action:"cancel",     meeting_id}                                                      -> cancels the meeting (Google tells the invitees)
//   POST ?hook=sync  (header x-sync-token)                                                      -> optional scheduled job: fetches transcripts of finished meetings
// Callers: signed-in fund-team members, or the BDD partner assigned to that startup (checked in the database).
// Secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN (the scstfund@ account, authorised once), SYNC_TOKEN (only for the scheduled job).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_TRANSCRIPT = 600_000;
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// ---------- Google ----------
class NotConfigured extends Error {}
let cached: { tok: string; exp: number } | null = null;
async function googleToken(): Promise<string> {
  const id = Deno.env.get("GOOGLE_CLIENT_ID"), sec = Deno.env.get("GOOGLE_CLIENT_SECRET"), rt = Deno.env.get("GOOGLE_REFRESH_TOKEN");
  if (!id || !sec || !rt) throw new NotConfigured("Google Meet is not set up yet");
  if (cached && cached.exp > Date.now() + 60_000) return cached.tok;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: sec, refresh_token: rt, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    console.error("google token", r.status, j?.error, j?.error_description);
    throw new Error("Google refused the sign-in. The connection to the scstfund account may need to be authorised again.");
  }
  cached = { tok: j.access_token as string, exp: Date.now() + Number(j.expires_in || 3000) * 1000 };
  return cached.tok;
}
async function g(method: string, url: string, tok: string, body?: unknown): Promise<{ status: number; data: any }> {
  const r = await fetch(url, {
    method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 404 && r.status !== 410) {
    console.error("google", method, url.split("?")[0], r.status, data?.error?.status, data?.error?.message);
  }
  return { status: r.status, data };
}

async function createMeeting(topic: string, start: Date, minutes: number, emails: string[], description: string) {
  const tok = await googleToken();
  const end = new Date(start.getTime() + minutes * 60000);
  const { status, data } = await g("POST",
    "https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all", tok, {
      summary: topic, description,
      start: { dateTime: start.toISOString(), timeZone: "Asia/Kolkata" },
      end: { dateTime: end.toISOString(), timeZone: "Asia/Kolkata" },
      attendees: emails.map((email) => ({ email })),
      guestsCanModify: false, guestsCanInviteOthers: false,
      conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } },
    });
  if (status < 200 || status >= 300) {
    throw new Error(data?.error?.message ? `Google Calendar could not create the meeting: ${data.error.message}` : "Google Calendar could not create the meeting.");
  }
  let ev = data;
  for (let i = 0; i < 5 && !(ev.hangoutLink && ev.conferenceData?.conferenceId); i++) {
    await new Promise((r) => setTimeout(r, 1200));
    const again = await g("GET", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(ev.id)}?conferenceDataVersion=1`, tok);
    if (again.status === 200) ev = again.data;
  }
  const code = String(ev.conferenceData?.conferenceId || "");
  const link = String(ev.hangoutLink || "");
  if (!MEET_CODE.test(code) || !link.startsWith("https://")) {
    try { await g("DELETE", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(ev.id)}?sendUpdates=none`, tok); } catch { /* best effort */ }
    throw new Error("Google did not give a Meet link for this meeting. Try again.");
  }
  return { event_id: String(ev.id), meeting_code: code, join_url: link };
}

// Asks Meet to record and transcribe by itself. Returns false when Google refuses (for example the Workspace edition does not include it).
async function enableAutoCapture(code: string): Promise<boolean> {
  try {
    const tok = await googleToken();
    const sp = await g("GET", `https://meet.googleapis.com/v2/spaces/${encodeURIComponent(code)}`, tok);
    if (sp.status !== 200 || !sp.data?.name) return false;
    const up = await g("PATCH", `https://meet.googleapis.com/v2/${sp.data.name}?updateMask=config.artifactConfig`, tok, {
      config: { artifactConfig: { recordingConfig: { autoRecordingGeneration: "ON" }, transcriptionConfig: { autoTranscriptionGeneration: "ON" } } },
    });
    return up.status === 200;
  } catch (e) {
    if (e instanceof NotConfigured) throw e;
    console.error("auto capture", (e as Error).message);
    return false;
  }
}

async function cancelMeeting(eventId: string) {
  const tok = await googleToken();
  const r = await g("DELETE", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(eventId)}?sendUpdates=all`, tok);
  if (r.status >= 300 && r.status !== 404 && r.status !== 410) throw new Error("Google Calendar could not cancel the meeting.");
}

// ---------- Transcript ----------
type Entry = { participant?: string; text?: string; startTime?: string };
function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}
function formatEntries(entries: Entry[], names: Record<string, string>, startedAt: string | undefined): string {
  const t0 = startedAt ? Date.parse(startedAt) : NaN;
  const out: string[] = [];
  for (const e of entries) {
    const text = String(e.text || "").trim();
    if (!text) continue;
    const t = Date.parse(e.startTime || "");
    const stamp = !isNaN(t) && !isNaN(t0) ? hms((t - t0) / 1000) : "00:00:00";
    const who = (e.participant && names[e.participant]) || "Participant";
    out.push(`[${stamp}] ${who}: ${text}`);
  }
  return out.join("\n");
}
async function pages(url: string, tok: string, key: string): Promise<any[]> {
  const all: any[] = [];
  let token = "";
  for (let i = 0; i < 60; i++) {
    const r = await g("GET", url + (token ? `&pageToken=${encodeURIComponent(token)}` : ""), tok);
    if (r.status === 404) return all;
    if (r.status !== 200) throw new Error("Google Meet would not share the transcript. Check that the Meet connection has the transcript permission.");
    all.push(...(r.data?.[key] || []));
    token = r.data?.nextPageToken || "";
    if (!token) break;
  }
  return all;
}
// Returns the transcript text, "waiting" (not produced yet) or "none" (the meeting has no transcript).
async function meetTranscript(code: string): Promise<string | "waiting" | "none"> {
  const tok = await googleToken();
  const filter = encodeURIComponent(`space.meeting_code = "${code}"`);
  const records = (await pages(`https://meet.googleapis.com/v2/conferenceRecords?filter=${filter}&pageSize=20`, tok, "conferenceRecords"))
    .sort((a, b) => Date.parse(a.startTime || "") - Date.parse(b.startTime || ""));
  if (!records.length) return "waiting";
  const parts: string[] = [];
  let sawTranscript = false;
  let latestEnd = 0;
  for (const rec of records) {
    if (!rec.endTime) return "waiting";
    latestEnd = Math.max(latestEnd, Date.parse(rec.endTime));
    const trs = await pages(`https://meet.googleapis.com/v2/${rec.name}/transcripts?pageSize=20`, tok, "transcripts");
    for (const tr of trs) {
      if (tr.state === "STARTED") return "waiting";
      sawTranscript = true;
      const names: Record<string, string> = {};
      for (const p of await pages(`https://meet.googleapis.com/v2/${rec.name}/participants?pageSize=250`, tok, "participants")) {
        names[p.name] = p.signedinUser?.displayName || p.anonymousUser?.displayName || p.phoneUser?.displayName || "Participant";
      }
      const entries = await pages(`https://meet.googleapis.com/v2/${tr.name}/entries?pageSize=100`, tok, "transcriptEntries");
      const text = formatEntries(entries, names, rec.startTime);
      if (text) parts.push(records.length > 1 ? `--- Session starting ${rec.startTime} ---\n${text}` : text);
    }
  }
  if (!sawTranscript) return Date.now() - latestEnd < 20 * 60000 ? "waiting" : "none";
  const full = parts.join("\n\n").slice(0, MAX_TRANSCRIPT);
  return full || "none";
}
async function saveTranscript(meetingId: string, r: string) {
  if (r === "waiting") { await admin.from("bdd_meetings").update({ transcript_status: "waiting" }).eq("id", meetingId).neq("transcript_status", "ready"); return "waiting"; }
  if (r === "none") { await admin.from("bdd_meetings").update({ transcript_status: "unavailable" }).eq("id", meetingId).neq("transcript_status", "ready"); return "unavailable"; }
  await admin.from("bdd_meetings").update({ transcript_text: r, transcript_status: "ready", transcript_at: new Date().toISOString(), status: "held" }).eq("id", meetingId);
  return "ready";
}

// ---------- Scheduled sync (optional) ----------
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length || !a.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function sync(req: Request): Promise<Response> {
  const secret = Deno.env.get("SYNC_TOKEN") || "";
  if (secret.length < 24) return json({ error: "The scheduled check is not set up." }, 503);
  if (!sameToken(req.headers.get("x-sync-token") || "", secret)) return json({ error: "Not allowed." }, 401);
  const now = Date.now();
  const { data: rows } = await admin.from("bdd_meetings")
    .select("id, meeting_code, starts_at, duration_min")
    .eq("status", "scheduled").in("transcript_status", ["none", "waiting"]).not("meeting_code", "is", null)
    .gt("starts_at", new Date(now - 28 * 86400000).toISOString()).limit(100);
  let checked = 0, ready = 0;
  for (const m of rows || []) {
    if (Date.parse(m.starts_at) + (m.duration_min + 5) * 60000 > now) continue;
    checked++;
    try {
      if ((await saveTranscript(m.id, await meetTranscript(m.meeting_code))) === "ready") ready++;
    } catch (e) {
      if (e instanceof NotConfigured) return json({ error: "Google Meet is not connected yet." }, 503);
      console.error("sync", m.id, (e as Error).message);
    }
  }
  return json({ ok: true, checked, ready });
}

// ---------- Main ----------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (new URL(req.url).searchParams.get("hook") === "sync") return sync(req);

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

      const description = `Business due diligence discussion for ${a.legal_name} (${a.app_no}), TN SC/ST Startup Fund.\n\nThe meeting will be recorded and transcribed so that the discussion can be reviewed by the fund team.\n\nTN SC/ST Startup Fund team, StartupTN`;
      const m = await createMeeting(`TN SC/ST Startup Fund: ${topic}`.slice(0, 250), start, minutes, [...emails], description);
      const capture = await enableAutoCapture(m.meeting_code);
      const { data: row, error: ie } = await admin.from("bdd_meetings").insert({
        application_id: app, partner_id: may === "partner" ? uid : null, topic, starts_at: start.toISOString(), duration_min: minutes,
        event_id: m.event_id, meeting_code: m.meeting_code, join_url: m.join_url, invited_emails: [...emails], created_by: uid,
        transcript_status: "none",
      }).select("id").single();
      if (ie || !row) {
        console.error("insert meeting", ie?.message);
        try { await cancelMeeting(m.event_id); } catch { /* best effort */ }
        return json({ error: "The meeting could not be saved." }, 500);
      }
      return json({ ok: true, meeting_id: row.id, join_url: m.join_url, emailed: emails.size > 0, invited: emails.size, auto_capture: capture });
    }

    if (b.action === "transcript" || b.action === "cancel") {
      const { data: m } = await admin.from("bdd_meetings").select("id, application_id, event_id, meeting_code, status, transcript_status").eq("id", String(b.meeting_id || "")).maybeSingle();
      if (!m) return json({ error: "Meeting not found." }, 404);
      const { data: may } = await admin.rpc("bdd_may_manage", { p_user: uid, p_app: m.application_id });
      if (!may) return json({ error: "You are not assigned to this startup." }, 403);
      if (b.action === "cancel") {
        if (m.status !== "scheduled") return json({ error: "Only a scheduled meeting can be cancelled." }, 400);
        if (m.event_id) await cancelMeeting(m.event_id);
        await admin.from("bdd_meetings").update({ status: "cancelled" }).eq("id", m.id);
        return json({ ok: true });
      }
      if (m.transcript_status === "ready") return json({ ok: true, transcript: "ready" });
      if (!m.meeting_code) return json({ error: "This meeting has no Google Meet code." }, 400);
      return json({ ok: true, transcript: await saveTranscript(m.id, await meetTranscript(m.meeting_code)) });
    }
    return json({ error: "Bad request." }, 400);
  } catch (e) {
    if (e instanceof NotConfigured) return json({ error: "Google Meet is not connected yet. Ask the admin to finish the Google Meet setup.", code: "meet_not_configured" }, 503);
    console.error("bdd-meeting", (e as Error).message);
    return json({ error: (e as Error).message || "Something went wrong." }, 502);
  }
});
