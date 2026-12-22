# Changelog

What changed for the people who use or run the engine. The commits have the detail.

## 22 December 2026

A review of the whole codebase, start to end. The most important corrections:

**The emails**
- An email is now about the founder's business: what it does, the one or two government schemes that suit it,
  what they bring, and what we would do. It no longer lists filing dates; those are on the company's page.
- The engine works out the business from the registered activity (and the company's own website, once the AI
  gateway is on), then matches it with a catalogue of 13 schemes. When it is unsure, the email says so.
- The quality check has 35 rules for a first email: among the new ones, no scheme that was not matched, no
  promise, and exactly one question. An email whose scheme closes after approval is stopped.
- A reply that is just "yes" (or "haan", "हाँ") is read as interest.
- Seven more schemes have rules. All must be checked again by 31 March 2027, or no email goes out.
- Admin shows what the engine understood of each business and what it would offer. The company page shows the
  schemes that suit it first.

**The mail setup check**
- SPF is followed the way a receiving server does, so a domain whose DNS host keeps the providers in a record of
  its own (GoDaddy) is no longer reported as wrong, and one that needs more than 10 lookups is.

**Reaching people**
- An email is neither lost nor sent twice when the worker stops half-way.
- A founder's reply that the mail server puts in Spam is read like any other, so nobody has to look for it
  there. Unrelated spam is not kept, and the monitor warns when a mailbox hides its Spam folder.
- More ways of saying "stop" are understood, in replies and on calls, and none is lost to a database error.
- Names the quality check wrongly refused are accepted; those companies could never have been emailed.
- A reminder needs only the confirmed dates. Schemes are shown only when they are confirmed too.

**The facts**
- Producer companies and LLPs get the deadlines the law sets for them, and producer companies are not offered
  schemes they cannot use.
- A lead's stage is never moved back by the nightly run.
- An address read from a website that proves to be another company's is removed.
- Startups that left a portal are retired, carefully, and names written in Devanagari reach a reviewer.

**New**
- A public deadline calculator: company type and date in, first-year dates and a calendar file out. It stays
  closed until a CA has signed the rules and answered the questions now marked in them (`open_for_ca`).
- The mail checks work for Google Workspace as well as Zoho, and preflight warns that Zoho's usage policy
  excludes marketing and automated email.

**Safety and privacy**
- The Admin pages' forms work in real browsers. They had been refused there, which the tests did not show.
- The crawler cannot be led to an internal address by a disguised link, and never waits without end.
- `privacy erase-name` also covers directors in bought data, and says so when the login may not erase.

**Running it**
- `setup.sh` checks the database before it replaces any code. `ship.sh` sends the last commit, nothing else.
- `/readyz` answers 503 while the database cannot be reached; `/healthz` says only that the process runs.
- A night on which a vendor refuses our key is "partial", and shows as an alert.
- `secrets:new` makes the engine's own production secrets.

**After updating:** run `migrate` with the admin connection string (`setup.sh` asks for it).

## 19 November 2026

- The evals: an outside auditor's scorecard of the whole engine (`evals/`).
- Funding news about companies in Uttar Pradesh, confirmed by a person before it is used.
- Sign-in from the platform signs the request's body. A demonstration with fictional companies.

## October to November 2026

The first version, in four phases: the data side, the knowledge base and need engine, outreach and the
company page, and voice, attribution and launch. Each has a report in `docs/`.
