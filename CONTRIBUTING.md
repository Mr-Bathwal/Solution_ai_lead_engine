# Working on the lead engine

## Set up

You need Node.js 22, Python 3.11.5 or later, and MongoDB 8 (the tests need only its `mongod` program).

```bash
cp .env.example .env                       # then fill in what you use; it is never committed
cd services && npm ci
cd ../ingest && python -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt \
  && .venv/bin/pip install --no-deps -e . && .venv/bin/pip install pytest
cd ../services && node src/cli.js migrate  # creates the collections in LEAD_DB
node src/cli.js demo:seed && node src/cli.js demo:serve   # a fictional company set, in its own database
```

On Windows the virtual environment's programs are in `.venv/Scripts`.

## Before you push

```bash
cd services && npm run lint && npm test
cd ingest   && ruff check src tests && .venv/bin/python -m pytest
node evals/run.mjs                         # from the repository's root, after a change to drafting, checks or matching
```

The tests start their own MongoDB and call no outside service. The same checks, ShellCheck, the API
description's lint and a dependency audit run on every push.

## How the code is written

- **A rule about people lives in one place.** Whether something may be sent is decided in `outreach/gate.js`
  and nowhere else. Do not add a second check that could disagree with it.
- **The database's shape is `schema/collections.json`**, for both languages. Change it there, then `migrate`.
- **Facts carry their source.** An attribute without a source and a date is refused by the database.
- **Every outside call has a cap, a time limit and an honest failure.** "We could not ask" is never stored
  as "there is none".
- **A step can be run twice.** Jobs, sends and events have an idempotency key.
- **Nothing personal goes into a log, an error text, a URL or a prompt.**
- **What a founder reads comes from `config/`**, with its law and source, and a person approves it.
- **A comment says why**, in plain words. The code says what.
- **A bug fix starts with a test that fails.**

Dates and months are Indian ones (IST), whatever the server's time zone; `util` in both languages has the helpers.

## Commits and releases

One subject per commit, its first line saying what is now true. Update `CHANGELOG.md` when users or
operators would notice. `ops/deploy/README.md` puts a release on the server.
