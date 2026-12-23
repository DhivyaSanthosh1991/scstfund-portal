# TN SC/ST Startup Fund — application portal

Two pages on one Supabase database:

| Page | Who uses it | Path |
|---|---|---|
| Application form | Startups (public) | `/` |
| Review pipeline | StartupTN fund team | `/review/` |

```
scst-fund-portal/
├── supabase/schema.sql   tables, access rules, file storage, submit check
├── web/index.html        public application form
├── web/review/index.html staff review pipeline (SOP phases 1–3)
├── web/config.js         your Supabase URL and public key
├── web/assets/base.css   shared styles
└── netlify.toml          hosting settings and security headers
```

## How it works

**Applicants** sign in with a 6-digit code sent to their email (no password), fill in eight sections, and can save and return. Every change saves automatically. They upload documents as PDF, JPG or PNG (up to 10 MB each).

**Eligibility is checked twice**: live on the form, and again on the server when they press Submit. The server refuses the submission unless:

- SC/ST founders together hold **more than 51%** of equity (exactly 51% is refused)
- founder shareholding does not add up to more than 100%
- at least one SC/ST founder is marked as holding operational and management control, and the applicant has described how control is held
- every SC/ST founder has a community certificate attached
- pitch deck, certificate of incorporation and cap table are attached
- all required fields, declarations and both consents are complete

On submit the application gets a number (`SCST-2026-0001`, …), is locked against further edits, and appears in the review pipeline at **Phase 1 · Validation**.

**Staff** sign in the same way, but only email addresses on the `staff` list get in. Staff see the submission read-only, verify eligibility (certificates, equity against the cap table, control), and move it through the SOP:

- Phase 1: validation → SME pitch → recommend for BDD, refer to MSME Dept, or reject. BDD needs an early or growth stage startup and all four pitch scores.
- Phase 2: BDD partner prepares the IM → IC (recommend to PSC or reject) → PSC (approve or reject)
- Phase 3: term sheet → LDD & FDD → SSHA → fund release
- IC or PSC can reject at any point from Phase 2.

Vendor handoffs use **Copy packet** buttons that put the application summary on the clipboard to email to the BDD or LDD partner. Vendors never get access to the system. Staff attach the IM, term sheet, LDD/FDD reports and SSHA as PDFs.

**What each person can see**

| | Applicant | Other applicants | Staff |
|---|---|---|---|
| Own draft | edit | — | — |
| Own submitted application | read | — | read |
| Review notes, scores, decisions | — | — | read and edit |
| Staff documents (IM, SSHA, …) | — | — | read and add |

Staff cannot change what the applicant submitted. If two staff members edit the same application at once, the second save is refused and the page reloads the latest version instead of overwriting.

## Setup

### 1. Supabase project
1. Create a project at supabase.com. Choose the **Mumbai (ap-south-1)** region so data stays in India.
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and run it. It is safe to run again later.
3. **Authentication → Providers → Email**: keep Email enabled.
4. **Authentication → Email templates → Magic link**: the email must contain the code. Put `{{ .Token }}` in the body, for example:
   `Your TN SC/ST Startup Fund sign-in code is {{ .Token }}. It expires in 1 hour.`
5. **Custom SMTP (required before launch)**: Supabase's built-in email sender only allows a few emails per hour. Under **Project Settings → Authentication → SMTP**, connect StartupTN's mail server or a sending service.
6. **Project Settings → API**: copy the Project URL and the `anon` public key into `web/config.js`. Never put the `service_role` key in the website.

### 2. Add staff
Staff accounts are created by an admin; the review page never creates new users.

1. **Authentication → Users → Add user**, enter the person's work email.
2. In **SQL Editor**, run:
   ```sql
   insert into public.staff (user_id, email, full_name, role)
   select id, email, 'Full Name', 'admin' from auth.users where email = 'name@startuptn.in';
   ```
   Use `role = 'reviewer'` for everyone except admins. Admins can also reopen closed applications.

To remove access: `delete from public.staff where email = 'name@startuptn.in';`

### 3. Deploy on Netlify
1. Put this folder in a GitHub repository, then in Netlify choose **Add new site → Import an existing project**. `netlify.toml` sets the publish folder. (Or drag the `web` folder onto Netlify's deploy page.)
2. Add a domain, for example a `startuptn.in` subdomain.
3. In Supabase **Authentication → URL Configuration**, set the Site URL to that domain.

## Before going live
- Have legal review the four declarations and consents on the last section of the form, and publish a privacy notice. Community certificates are sensitive personal data under the DPDP Act, 2023.
- Confirm the eligible entity types and any other scheme rules. Only the more-than-51% equity and control rules are enforced.
- Turn on CAPTCHA under **Authentication → Bot and abuse protection**. The form will then need a CAPTCHA widget added to the sign-in step; ask me to add it.
- Decide how long applications and documents are kept, and enable database backups (Supabase Pro plan).
- Run one full test application end to end with real email.

## Tests that were run
- **Database (153 checks)** in a local Postgres with the access rules on: applicants cannot set their own status or number, cannot edit after submitting, cannot see each other's data or files, cannot upload into another folder or the staff folder, and cannot see review data or staff documents. Submission is refused at 30% and at exactly 50% SC/ST equity and when control sits only with a non-SC/ST founder, and accepted at 55% combined (SC + ST). Staff can move stages, log activity and upload, but cannot alter the applicant's answers.
- **Pages (140 checks)** in a headless browser against a stand-in database: autosave, the live equity meter, founder certificates, repeating rows, the submit checklist, staff validation and stage moves, the MSME referral, and refusal of a stale save.

Not yet tested against a real Supabase project: email delivery, file uploads to the real bucket, and Supabase's own row filters.

## Later: handing over to the StartupTN portal team
`supabase/schema.sql` is the specification: field list, validation rules and access rules. If the portal team builds the public form on the same tables, the review pipeline keeps working unchanged.

To rerun them: `cd tests && npm install && npm test`.

## Site layout

- `/` public home page for the scheme (bilingual English/Tamil, eligibility guide, process, terms, FAQ, contacts)
- `/apply/` the application form (sign-in by emailed code)
- `/review/` staff pipeline

Home page text comes from the scheme brochure and the Terms and Conditions. Tamil text for the definition,
fund description and eligibility is the brochure's own wording; the rest was written for this site and should be
checked by a Tamil-speaking colleague before launch.

## Autofill from uploaded documents

When an applicant uploads a pitch deck, certificate of incorporation, shareholding pattern or a founder's
community certificate, the form calls the `extract-document` Edge Function
(`supabase/functions/extract-document`). It downloads the file as the applicant, asks Claude to read it, and the
form fills **only empty fields**, highlights them, and flags mismatches (name on certificate vs founder, SC/ST
category vs selection, form vs certificate legal name). It never fills community, "holds control" or any declaration.

- Secret: `ANTHROPIC_API_KEY` (Supabase → Edge Functions → Secrets). Never put it in `config.js`.
- Limit: 30 reads per applicant per 24 h (table `extraction_log`).
- Staff must still verify certificates by eye; the reader checks nothing about authenticity.
- The privacy notice must say uploaded files are processed by an AI service (Anthropic).


## Stage 1: initial application and screening

- The public form (`/apply/`) now collects only the **initial application**: applicant, startup, founders with community certificates, funding requirement, pitch deck and incorporation certificate / Udyam. The detailed form is collected later, from selected applicants.
- Each application belongs to a **financial year** (April to March). An applicant rejected in an earlier year can sign in with the same email and start a new application.
- On `/review/`, a fund-team member ticks the five eligibility checks, then **selects** or **rejects** (a note for the applicant is required on rejection). Nothing is emailed until someone clicks **Send email**.
- The applicant sees the result on `/apply/` only after the email has been sent. Sent emails are logged in `public.notifications`.

### Email sending (Edge Function `notify-applicant`)

Add these secrets under Supabase → Edge Functions → Secrets:

| Secret | Value |
| --- | --- |
| `SMTP_HOST` | `smtp.gmail.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | `scstfund@startuptn.in` |
| `SMTP_PASS` | the 16-character app password |
| `SITE_URL` | optional, defaults to `https://scstfund-portal.netlify.app` |

Database changes for this stage are in `supabase/stage1.sql` (also appended to `schema.sql`).

## Stage 2: detailed application and audit trail

Applied to the live project as migrations `scst_fund_stage2_detailed_audit` and `scst_fund_audit_helper_search_path` (SQL in `supabase/stage2.sql`).

**Detailed application.** When the fund team clicks "Send email" on a selection, the applicant's dashboard (`/apply/`) opens a five-section detailed form (founders and product, finances and team, go-to-market, fund requirement, review and submit). It opens only after the selection email has been sent, saves as the applicant types, and is checked again on the server when submitted (including that the use of funds adds up to the funding required). Submitting moves the application to "Detailed review". The fund team sees the answers in the Application tab of the review page. The selection email now tells the startup to open `/apply/` and sign in with the same email.

**Audit trail.** Admins see an "Audit trail" tab on the review page: every screening decision, stage move, edit (with old and new values), document attached, removed or opened, email sent, and every change to who has fund-team access. Entries are written by database triggers, so they cannot be skipped, edited or deleted from the browser or by a reviewer. Admins can filter by person, type and date, search, and download a CSV. The page also lists each fund-team login with last sign-in and the number of actions in the last 30 days.

## Stage 3: Google Form alignment

Applied as migration `scst_fund_stage3_declarations` (SQL in `supabase/stage3.sql`). The first application now carries the declarations from the Google Form (accuracy, eligibility criteria, selection process, registration and location, legal entity registration, final confirmation), each with its Tamil text, above the eligibility conditions. The incorporation or registration number is required. District names match the Google Form ("Kanchipuram", "Kanyakumari"). The detailed form shows the Tamil text of each question from the Google Form. The DPIIT question and the use-of-funds heading have no Tamil in the Google Form, so none is shown. Please have the Tamil text checked by a native reader before launch.

## Google Sheet tracker

`sheets/Code.gs` is a Google Apps Script that copies the portal into a Google Sheet every 15 minutes, through the `export-applications` Edge Function. Tabs: Summary (by financial year and step), Applications, one tab per phase (1 Screening, 2 Detailed application, 3 Detailed review, 4 BDD, 5 IC, 6 PSC, 7 Term sheet, 8 LDD & FDD, 9 SSHA, 10 Fund release), Founders and Audit trail. A phase tab lists every application that has reached that phase, with "Completed", "In progress" or "Rejected" in the status column.

1. Supabase → Edge Functions → Secrets: add `EXPORT_TOKEN` (a long random string, 30+ characters).
2. Create a Google Sheet, then Extensions → Apps Script. Paste `Code.gs`.
3. Project Settings → Script properties: add `EXPORT_TOKEN` with the same value.
4. Run `syncApplications` once (approve the permissions), then run `createTrigger`.

The sheet contains applicants' names, phone numbers, emails and the fund team's activity. Share it only with the fund team.


## Stage 4: Business due diligence (BDD)

- `supabase/stage4.sql` (also appended to `schema.sql`): BDD partner role, invitations, assignments, meetings, partner reports, access rules and audit entries.
- `web/bdd/`: the partner page. Partners sign in with a one-time code and see only the startups assigned to them.
- Review page: a **BDD partners** tab (admin) to add or remove partners; the BDD step assigns partners, shows meetings and transcripts, and lets the fund team accept, send back or reject the partner's report.
- `supabase/functions/bdd-meeting`: creates a Google Meet through Google Calendar (Google sends the invitations to the founders, the partner and anyone added), asks Meet to record and transcribe automatically, and saves the transcript. Deploy with JWT verification off (the function checks the caller itself).

### Google Meet setup (one time, done by whoever administers the startuptn.in Google Workspace)

1. In Google Cloud (a project under the startuptn.in organisation): enable **Google Calendar API** and **Google Meet REST API**.
2. OAuth consent screen: user type **Internal**. Add these scopes: `https://www.googleapis.com/auth/calendar.events`, `https://www.googleapis.com/auth/meetings.space.settings`, `https://www.googleapis.com/auth/meetings.space.readonly`.
3. Credentials: create an **OAuth client ID** of type Web application, with the redirect URI `https://developers.google.com/oauthplayground`.
4. Open the OAuth Playground, click the gear, tick "Use your own OAuth credentials", and enter the client ID and secret. Enter the three scopes above, authorise while signed in as **scstfund@startuptn.in**, click "Exchange authorization code for tokens" and copy the **refresh token**.
5. In Supabase (Project Settings, Edge Functions, Secrets) add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_REFRESH_TOKEN`. Never paste them in chat or the website.
6. In the Google Admin console (Apps, Google Workspace, Google Meet, Meet video settings) make sure recording and transcripts are allowed for the scstfund account. They need a Workspace edition that includes them (for example Business Standard or above).
7. Meet starts recording and the transcript when someone with permission to record, normally a fund-team member from startuptn.in, joins the meeting.

Transcripts are fetched with the **Get transcript** button, and Google keeps them available through the API for 30 days after the meeting, so fetch them within that time.

Optional: fetch finished transcripts automatically. Add a Supabase secret `SYNC_TOKEN` (30 or more random characters) and, in Supabase Cron, an HTTP request every 15 minutes to `https://<project>.supabase.co/functions/v1/bdd-meeting?hook=sync` (method POST) with the header `x-sync-token` set to the same value.

If Google later says the connection was refused, repeat step 4 to get a new refresh token and update the secret.

## Stage 5: AI BDD analyst and document requests

- `supabase/stage5.sql` (also appended to `schema.sql`): document requests, the AI's document readings, run log, report drafts, and the rule that a different person confirms an AI-prepared report. **Already applied to the live project. Do not run it again, and do not run `stage4.sql` again.** (Both are safe on a fresh project only.)
- `supabase/functions/bdd-ai`: the AI analyst. Deploy with JWT verification **off** (the function checks the caller itself). It uses the existing `ANTHROPIC_API_KEY` secret. Optional secret `BDD_AI_MODEL` to change the model (default `claude-sonnet-5-5`).
- `supabase/functions/notify-applicant`: now also emails the list of requested documents (`bdd_docs`).
- Review page, BDD step: **AI analyst** panel. Read the documents, pre-meeting brief, propose document requests, meeting notes from a saved transcript, and a full BDD report scored on the 100-point matrix (tiers A 80+, B 65-79, C 50-64, D below 50). Only fund-team reviewers and admins can use it; BDD partners and applicants cannot.
- Document requests: the AI proposes, the fund team edits and approves, the startup then sees them on its page and uploads against each one.
- The AI report is a draft. The person who prepares it ticks that they have read all of it and submits it; a different team member confirms, sends back or rejects it. Scores are clamped to the matrix by the database. Every run is in the audit trail.
- Applicant documents and answers are sent to the Anthropic API to be read. **Add this to the privacy notice** before real applicants use the BDD step.
- The AI cannot visit the startup, check GST, MCA or bank records, or confirm a document is genuine. The report lists what a person must still verify.
- Note: the fund brochure says "More than 50%" SC/ST equity; the portal checks "more than 51%", as decided. Align the two.
