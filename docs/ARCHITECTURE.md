# Architecture, on one page

What runs, what it reads and writes, and why it is built this way. For how to operate it, see
`docs/HANDOVER.md`; for the agreements with the platform, `docs/PLATFORM_CONTRACTS.md`.

## The flow

```mermaid
flowchart LR
  subgraph sources[Public and bought sources]
    MCA[MCA monthly file]
    POR[State portals, incubators, news]
    VEN[Company data vendor]
    WEB[Companies' own websites]
  end
  subgraph ingest[ingest: Python, once a night]
    COL[Collect] --> KB[Match to one company] --> ENR[Enrich] --> NEED[Deadlines, schemes, fit, shortlist]
  end
  DB[(MongoDB)]
  subgraph services[services: Node.js, always on]
    PLAN[Plan and draft] --> QC[Quality check] --> APP[A person approves] --> GATE[Compliance gate] --> SEND[Send]
    PAGES[Company pages: claim, consent, unsubscribe]
    INBOX[Read replies]
    ADMIN[Admin pages, API, MCP]
  end
  sources --> COL
  NEED --> DB --> PLAN
  SEND --> FOUNDER((Founder)) --> PAGES --> DB
  FOUNDER --> INBOX --> DB
  PLATFORM[SolutionAI platform] <--> ADMIN
  ADMIN <--> DB
```

## What runs

| Process | Port | Does |
|---|---|---|
| `leadengine-worker` | none | takes due jobs: drafts, sends, reminders, call backs |
| `leadengine-pages` | 8791 | the founders' pages and the WhatsApp and voice webhooks; the only part the internet reaches |
| `leadengine-admin` | 8790 | the team's pages, their JSON API, the platform's events and the MCP tools; reached through the platform's proxy or an SSH tunnel |
| cron | none | the nightly data run, the morning plan, the mailbox reader, backups, the monitor (`ops/SCHEDULE.md`) |

The nightly run, in order: load an uploaded MCA file, match every record to a company, enrich, match again if
that brought something new, read websites, then work out needs and the shortlist. A step that fails is
recorded and raises an alert; the others still run.

## Where a message can be stopped

1. **Planning** picks from the month's shortlist, never from the holdout.
2. **The quality check** refuses a draft with a fact that is not in its evidence.
3. **A person** approves the exact text. An edit is checked again.
4. **The gate** decides at the moment of sending: approval, age, facts, CA's sign-off, state, legal basis,
   consent, mailbox, day and hour, suppression, and the contact budget, taken in one atomic step.

Only the gate can release a message, whoever asks.

## Decisions, and what they cost

| Decision | Why | The cost |
|---|---|---|
| Two languages, one schema file | Python has the data tools, Node serves the platform's stack | Some helpers exist twice, the deadline arithmetic among them; tests hold them to the same answers |
| A job table in MongoDB, no queue service | One thing fewer to run and pay for | Workers poll, so a job can wait up to half a minute; it suits this volume, not a very large one |
| Facts are data with a source, rules are JSON files | A CA can read and sign them; a correction needs no code | A rule the format cannot express needs a code change |
| Nothing goes out without a person | A wrong date from us costs a founder money | The team's time limits the volume, which is intended |
| Suppression by keyed hash | We can keep a "never contact" promise without keeping the address | Losing `CONTACT_KEY_SECRET` loses the list, so two copies of it must be kept |
| One company in ten is never contacted | The only honest way to know what the outreach adds | A tenth of the reach |
| Pages without JavaScript | Nothing to exploit, fast on a cheap phone | Fewer conveniences |
| One small server | Fits the budget and the load | Its failure stops the engine until it is restored; nothing is lost that a backup holds |

## Where to look

| To change | Go to |
|---|---|
| what a message may say | `config/outreach.json`, `services/src/outreach/` (`draft.js`, `qc.js`) |
| whether it may be sent | `services/src/outreach/gate.js`, `budget.js`, `config/caps.json` |
| a deadline or a scheme | `config/rules/`, then the CA's sign-off |
| who is shortlisted | `config/fit.json`, `ingest/src/leadengine/need/` |
| which records are the same company | `ingest/src/leadengine/kb/` |
| a new data source | `ingest/src/leadengine/sources/`, beside the existing ones |
| the database | `schema/collections.json`, then `migrate` |
