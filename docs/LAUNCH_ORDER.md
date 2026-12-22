# Launch order: one item at a time (22 December 2026)

The code for this phase is finished and tested: both test suites pass, the evals find nothing above
Low, and the dependency audits report no known vulnerabilities. What stands between the engine and
its first real email is outside the code: each preflight check that still fails names a person, a key
or a document.

Take the items in order. Each says who does it, why it is where it is, how to do it, and the command
or preflight line that shows it is done. Run `node src/cli.js preflight` (in `services/`) after each
one: the item is done when its line turns to PASS.

**Start the four long waits first, on day one, in parallel:** the mailbox warm-up (item 1, three
weeks), the CA's review of the rules (item 3), the lawyer's review (item 4) and DLT for voice
(item 30, weeks). Everything else takes hours, not weeks.

If the mailboxes start warming on 28 December (the DKIM key takes up to three days), the earliest day for
real emails is **18 January 2027** (day 22 of the warm-up, 25 emails per mailbox, 30 from 25 January).

**The owner's decision, 22 December: nothing is bought until every test has passed.** The outreach domain
and the mailboxes (item 1) are then the last purchase. The 21 days of warm-up start on the day they are
bought, so each week of waiting moves the first real email by a week. Items 2 to 5 cost no subscription
and can go ahead at once.

---

## Stage A: the things only we can start (no server needed)

### 1. Set up the two outreach mailboxes, and warm them for real
- **Who:** Sujas (domain and payment), Gourav (the rest). **Time:** 2 hours to set up, a wait of up to
  3 days for the DKIM key, then 10 minutes a day for 21 days.
- **Why first:** it is the longest wait, and it cannot be hurried. `ops/warmup_plan.csv` logs no sends and
  both mailboxes are unset, although `config/caps.json` counts the warm-up from 28 October. Brand-new
  mailboxes at full volume land in spam and damage the domain.
- **Choose the provider before anything else.** On 22 December we read the providers' own rules:
  - **Zoho Mail** (the first plan) says it cannot be used for promotional, marketing or automated email,
    and gives no refund when it blocks an account for that. Three weeks of warm-up could be lost.
  - **Google Workspace** forbids unsolicited *bulk* email. Its Gmail policy also says not to send
    unsolicited commercial mail. A few approved emails a day to companies' registered addresses is far
    from bulk, but it is not a written yes: put the question to the lawyer with item 4.
  - **Microsoft 365** is retiring password sign-in for apps that send, with its removal expected in 2027;
    our sender signs in that way.
  The engine works with either of the first two; only the settings differ. Preflight warns while it is Zoho.
- **How** (for Google Workspace; for Zoho, `ops/WEEK1_ACTIONS.md`, items 2 and 3):
  1. Buy the outreach domain, never `solutionai.in` itself, in the company's name. Redirect its website to
     `https://solutionai.in`.
  2. Start Google Workspace on that domain with two users, each a real person. Turn on 2-Step
     Verification for both.
  3. Add Google's MX record, the SPF record `v=spf1 include:_spf.google.com ~all` (exactly one SPF
     record), and DMARC at `_dmarc`: `v=DMARC1; p=none; rua=mailto:dmarc@<domain>`.
  4. After 24 to 72 hours, make the DKIM key in the Admin console (Apps, Google Workspace, Gmail,
     Authenticate email): 2048-bit, selector `google`. Publish it, wait, then press Start authentication.
  5. Check: `python ops/check_email_dns.py <domain>`. Every line must say OK.
  6. Turn IMAP on, and make one app password in each mailbox. In `.env`: `SMTP_HOST=smtp.gmail.com`,
     `IMAP_HOST=imap.gmail.com`, `DKIM_SELECTOR=google`, and `MAILBOX_1_ADDRESS`, `_NAME`, `_TITLE`,
     `_SMTP_PASSWORD`, then the same for mailbox 2.
  7. Set `email.warmup_start` in `config/caps.json` to the first real day, and the dates in
     `ops/warmup_plan.csv` to match. Send by hand, to people who will answer, and fill the `sent` column
     each day. Commit it: each ship copies `ops/` and `config/` over the server's.
- **Done when:** `preflight --live` shows PASS for both mailboxes' SMTP, IMAP and Spam folder and for MX,
  SPF, DKIM and DMARC, and the warm-up log has its 21 days.

### 2. Download November's MCA incorporation file, and load it
- **Who:** Gourav. **Time:** 15 minutes. **Cost:** free.
- **Why:** no company incorporated in November is in the database, so there is no December
  shortlist (preflight FAIL `MCA file`, WARN `shortlist`). Each month's shortlist is drawn from the
  companies incorporated the month before.
- **How:** download MCA's monthly incorporation report for November 2026 from the same MCA page as
  October's (Week 1 actions, item 9). Upload it on Admin, Data health, MCA file, or run
  `leadengine ingest mca <file>`. Then `leadengine nightly --month 2026-12`.
- **Done when:** preflight shows PASS for `MCA file` and `shortlist`. December's file follows in the
  first week of January; the monitor raises an alert if it is late.

### 3. A partner CA confirms the deadline and scheme rules
- **Who:** Sujas asks the CA; Gourav sends the two files in `config/rules/`. **Time:** the CA's;
  about an hour of reading. **Cost:** the CA's fee, if any.
- **Why:** every email offers one or two of the 15 schemes in `config/rules/schemes.json`, and the company
  page shows filing dates. Until a CA has confirmed the rules,
  the gate holds every message (preflight FAIL `CA sign-off`).
- **Also:** SolutionAI confirms the two service sentences in `config/offers.json` (`services`): they come
  from the company's website, and every email repeats them.
- **How:** Week 2 actions, item 3. Our own open questions are in the file itself, marked
  `open_for_ca`: the CA answers each by correcting the rule, and the line is removed. Then the CA
  fills `confirmed_by` and `confirmed_on` in each file.
- **Done when:** preflight shows PASS for `CA sign-off`. The next nightly applies it.

### 4. One short legal review, covering everything that waits on a lawyer
- **Who:** Sujas asks a technology lawyer. **Time:** one review. **Cost:** the lawyer's fee.
- **Why:** one review clears five gates at once: the first-email template and the claim form
  (Week 3, item 6), the privacy notice (item 5 below), the Hindi pages (item 28), writing to
  addresses on companies' own websites (item 29) and the call script (item 30).
- **What changed:** since 22 December the first email offers our help with government schemes instead of
  listing filing dates. It is more plainly an offer of services, and the pack asks the lawyer about that.
- **How:** send the legal review pack (`docs/legal/`, kept out of the public repository).
- **Done when:** the pack's questions are answered in writing.

### 5. Publish the privacy notice and a contact for withdrawals
- **Who:** Sujas. **Time:** 1 hour once the lawyer has read it. **Cost:** free.
- **Why:** the claim form links to the notice and names the contact (preflight FAIL `privacy notice`).
- **How:** publish it on the company website. Set `PRIVACY_NOTICE_URL` and `PRIVACY_CONTACT`.
- **Done when:** preflight shows PASS for `privacy notice`.

### 6. The MCA data vendor's key, for registered emails
- **Who:** Gourav. **Time:** 30 minutes. **Cost:** within `caps.json`, at most 200 paid profiles a
  month.
- **Why:** the registered email is the only address the engine writes to. Without the key, no
  shortlisted company has one (preflight FAIL `registered emails`).
- **How:** Week 2 actions, item 1. Set `INFYNER_API_KEY`. Try one company with
  `leadengine enrich probe <CIN>`, then run `leadengine enrich run --month 2026-12`.
- **Done when:** preflight shows PASS for `registered emails`.

## Stage B: put it on the server (needs Murari's team)

### 7. Server access, and ship the engine
- **Who:** Gourav, with server access from Murari's team. **Time:** 2 hours. **Cost:** the
  existing server.
- **How:** follow `ops/deploy/README.md`, which uses `ops/deploy/ship.sh`. Have the database's admin
  connection string at hand: the set-up asks for it once, to create the collections. The scripts pass
  ShellCheck, but no real server has run them yet, so allow time for a surprise.
- **Done when:** `node src/cli.js preflight --live` on the server lists only outside items.

### 8. Production secrets, once
- **Who:** Gourav, with Murari's team. **Time:** 20 minutes.
- **How:** in `services/`, `node src/cli.js secrets:new --ssm /leadengine/prod` prints one
  `aws ssm put-parameter` command for each of the engine's own secrets (`HOLDOUT_SALT`,
  `CONTACT_KEY_SECRET`, `PAGE_SECRET`, `ADMIN_SESSION_SECRET`, the two `PLATFORM_*` secrets and
  `WHATSAPP_VERIFY_TOKEN`). Run them on a machine with the AWS CLI. None uses `--overwrite`, so AWS
  refuses any parameter already stored (`ParameterAlreadyExists`), and it keeps its value. In Git
  Bash, put `MSYS_NO_PATHCONV=1` in front of the `node` command. Send the `PLATFORM_*` values to Murari's team privately. Keep a second copy of
  `CONTACT_KEY_SECRET` (Week 2 actions, item 2, and `docs/HANDOVER.md`, "Secrets"). Point
  `LEDGER_ANCHOR_FILE` at append-only storage. Never change `HOLDOUT_SALT` afterwards: it decides
  who is in the holdout.
- **Done when:** the CORE section of preflight has no WARN.

### 9. The database user
- **How:** create `lead_engine_app` as `ops/mongodb-access.md` says, then `npm run migrate`. This
  applies the current validators, including the two optional fields added on 22 December
  (`source_state.gone_since`, `ingest_runs.complete`).
- **Done when:** preflight shows PASS for `database user`.

### 10. The company pages behind the platform's HTTPS proxy
- **Who:** Murari's team. **How:** Week 3 actions, item 2. Set `PUBLIC_BASE_URL`.
- **Done when:** `https://<PUBLIC_BASE_URL>/healthz` answers "ok", and preflight shows PASS for
  `PUBLIC_BASE_URL`.

### 11. Backups off the server, and one restore
- **Who:** Gourav. **Cost:** under ₹50 a month.
- **How:** `ops/deploy/README.md`, step 7. Set `BACKUP_S3_URI`. Then restore one backup into a
  scratch database (`docs/HANDOVER.md`, "The database is lost or damaged").
- **Done when:** both backup lines in preflight show PASS, and the restore says `"ok": true`.

### 12. The daily summary and the monitor
- **How:** set `SUMMARY_TO` (the team's addresses). The cron sends the monitor's numbers to
  CloudWatch (Week 4 actions, item 3).
- **Done when:** the first summary arrives at 08:00, and `lead-engine monitor` shows in CloudWatch.

### 13. Admin sign-ins for the team
- **How:** Week 2 actions, item 6.
- **Done when:** each reviewer can open `/admin`.

### 14. GDELT from the server
- **Why:** from the laptop's network, GDELT's API host resets every connection (its other hosts
  answer), so the news step reads only the three feeds. Entrackr's feed moved to `/rss` and is
  fixed.
- **How:** run `leadengine ingest news --dry-run` on the server. If GDELT is still unreachable, set
  `gdelt.enabled` to false in `config/news.json`.
- **Done when:** the dry run reports every source read.

### 15. The monthly retention
- **Who:** Gourav, on the 1st of each month. It is not in the cron on purpose: a person reads the
  dry run first.
- **How:** run `leadengine privacy retention`, read the dry run, then `--apply`.

## Stage C: rehearse, then send

### 16. One end-to-end run on staging, to our own addresses
- **Who:** Gourav and one reviewer. **Time:** 2 hours.
- **How:** `staging:seed`, then `staging:smoke` (Week 4 actions, item 4, and its checklist).
- **Done when:** the checklist is ticked.

### 17. Label the 190 match pairs
- **Who:** the reviewers. **Time:** about 2 hours, shared.
- **Why:** until people have labelled pairs, the matcher's precision is measured only on built
  test cases. Labels give a figure with its interval, on real data.
- **How:** Admin, Review, Label pairs.
- **Done when:** precision on the held-out links shows with its interval, and `leadengine kb eval`
  agrees.

### 18. An email verification service
- **Who:** Gourav. **Cost:** free credits, then about ₹0.30 an address, at most 200 a month.
- **Why:** it catches mailboxes that do not exist before they bounce. Bounces above 2% pause a
  mailbox.
- **How:** Week 4 actions, item 22.
- **Done when:** preflight shows PASS for `address checks`.

### 19. Switch from the outbox to real sending
- **When:** only when every FAIL above is PASS.
- **How:** set `OUTREACH_TRANSPORT=smtp`, then restart the worker.
- **Done when:** preflight says READY.

### 20. The first approved emails
- **Who:** Gourav and one reviewer, every working day (about 20 minutes).
- **How:** approve every draft at first (`docs/HANDOVER.md`, "The routine").
- **Done when:** the approval queue and the inbox are empty each evening.

### 21. Read and label the replies
- **How:** label each reply as it is dealt with. After 100 replies, run `inbox:export-labels` and
  `eval:replies --real`. After 100 reviewer decisions, run `approval:agreement`; at 95% or more,
  decide on sample approval (Week 4 actions, items 10 and 24).

## Stage D: the platform (Murari's team, in parallel with B and C)

22. **Sign-ups, service requests and payments sent to the engine**, so results can be counted:
    `PLATFORM_EVENTS_SECRET`, and the endpoints built to `docs/platform-openapi.yaml`. Done when
    `platform:check` passes and a signed test event returns `{"received": 1, "failed": 0}` (Week 4
    actions, items 2 and 15).
23. **The Admin pages inside the platform portal:** signed headers from the proxy, or a service
    token (Week 4 actions, item 17). Done when preflight shows PASS for `Admin sign-in`.
24. **The onboarding and notification addresses:** `PLATFORM_ONBOARDING_URL` and
    `PLATFORM_NOTIFY_URL` (`docs/PLATFORM_CONTRACTS.md` 3.1 and 3.2).
25. **The LLM gateway and the rules engine:** `LLM_GATEWAY_URL` and `_KEY`, and `RULES_ENGINE_URL`.
    Until they exist, the reviewed templates write every email and the provisional rules decide.
26. **The MCP tools for Mr. AI** (Week 4 actions, item 9).

## Stage E: more channels, each behind its own gate

27. **A search API key for company websites** (Week 4 actions, item 25). Free tier, at most 1,000
    searches a month.
28. **The Hindi company page and claim form**, after the lawyer and a native Hindi reader (Week 4
    actions, item 20).
29. **Writing to addresses on companies' own websites**, only if the lawyer says yes (Week 4 actions,
    item 26).
30. **Voice:** DLT registration, a 140-series number, the script signed off, then switched on (Week 4
    actions, items 6 to 8). Start DLT on day one: it takes weeks.
31. **WhatsApp:** Meta verification, the four templates, and the webhook (Week 3 actions, item 4;
    Week 4 actions, item 12).
32. **The first campus campaign**, when an E-Cell or fest is agreed (Week 4 actions, item 23).
33. **The public deadline calculator** (`PUBLIC_BASE_URL/deadlines`): a founder picks the company type
    and date, and gets the first-year dates with a calendar file. It is built and tested, and needs no
    lead, mailbox or message, so it can open as soon as items 3 and 10 are done. Set
    `calculator.enabled` to true in `config/outreach.json`, ship, and restart the pages. It stays closed
    while the rules are unsigned or an `open_for_ca` question is left. To count what it brings, add a
    campaign for it and name it in `calculator.campaign`. Done when preflight shows PASS for
    `deadline calculator`. To see it before that, run `demo:serve`.

## For the engineers, any time

- Run `node evals/run.mjs` after every change to drafting, the quality check or the gate.
- Re-check dependencies before each ship: `npm audit` in `services/`, and the Python side against
  OSV (on 22 December it found two advisories, in dnspython and soupsieve, both now pinned above
  in `ingest/pyproject.toml`; 0 remain). `pip-audit` does the same where it can be installed.
- When the first real names written in Devanagari arrive, look at them in the review queue.
  Matching them is new, and has only been measured on built test cases.

## What changed on 22 December

- **The emails are about the founder's business**, no longer a list of filing dates. The engine names
  what the company does, matches the schemes that suit it and are open to it, and offers our help with
  them (README, "What Week 3 delivers"). Seven schemes were added to the rules, each with its official
  source; the CA confirms all 15 with item 3.
- **The schemes must be checked again by 31 March 2027** (`config/offers.json`, `recheck_by`), or emails stop.
- **Names written in Devanagari** are romanized and compared with the English names by their
  consonants. A match is only ever sent to a reviewer, never linked automatically. The matching
  eval's one missed same-company pair now reaches a person (34 of 34), with no wrong links.
- **Startups that left a portal** are retired, but only after two complete crawls in a row miss them,
  and never more than 5% at once. Nothing is deleted. A retired startup shows as "no longer listed"
  on the company page and stops counting for matching.
- **Entrackr's feed** moved to `https://entrackr.com/rss`; the news step reads three feeds again.
- **The MongoDB driver** moved to 7.9.1, which fixes three published advisories (one critical) in
  7.7.0.
- **The Exports page** used the wall clock where the server uses its own clock. The download link
  vanished in a test once real time passed the test's date; fixed.
- **A database that cannot be reached** now gives one plain line and exit code 3 on both command
  lines, not a stack trace. The address is shown without its password.
- **Preflight warns** when the warm-up is counted as over but nobody logged a send.
- **New tests:** the year end in IST (the month, the vendor caps, the send window, the email Date
  header, the January shortlist and the first-year deadlines), transliteration, and retirement.
- **Python dependencies** were checked against OSV: dnspython (pulled in by pymongo) and soupsieve
  (by beautifulsoup4) had published advisories, and are now pinned to fixed versions. The 200-page
  extraction golden set gives identical results on the new soupsieve.
- **`secrets:new`** makes the engine's own production secrets in the right format, as Parameter
  Store commands or `.env` lines, and never replaces one already set (item 8).
- **`env_from_ssm.sh`** warns, by name only, about a stored value with surrounding quotes or spaces,
  or a backslash.
- **A retired portal entry stays on its company's page**, marked "no longer listed", while its
  facts stop being used; the company keeps it in `ids.uplc_former`. If the portal lists it again,
  it comes back.
- **The review queue** names the two spelling-based methods ("the same name in another spelling",
  "the name written in Devanagari") and hides their placeholder score.
- **The demo** shows both: a startup named in Devanagari waits in the review queue, and a company
  page shows an entry the portal no longer lists.
