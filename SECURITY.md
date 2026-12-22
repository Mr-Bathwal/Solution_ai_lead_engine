# Security

## Reporting a problem

Please report it privately: on this repository's **Security** tab, choose **Report a vulnerability**. Do not
open a public issue, and do not include real personal data. Say what you did, what happened, and what you
expected. Only the latest commit on `main` is maintained.

If you received an email from the engine and want it to stop, use the unsubscribe link in it. That works at
once and needs no report.

## What the engine protects, and how

| At stake | What protects it |
|---|---|
| People's addresses and names | Kept in few places, each with its source and legal basis; masked in the Admin pages unless an admin asks, and every such view is logged; erased with `erase` and `privacy erase-name` |
| Consent and history | Append-only collections the application's database login cannot change; the consent ledger is a hash chain, anchored outside the database |
| People who said no | One suppression list for every channel, keyed on an HMAC of the address, checked again at the moment of sending |
| Admin access | Tokens stored as hashes, roles, CSRF tokens, same-origin checks, throttled failures; requests from the platform are signed, body included, and cannot be replayed |
| The founders' pages | Unguessable links, no JavaScript, a strict Content-Security-Policy, separate from the Admin pages |
| Our own network | The crawler refuses internal addresses, checked on the host it will really connect to |
| Secrets | Only in the environment (AWS Parameter Store in production), never in the code or the logs. Two commands print one, once, because that is their job: `secrets:new` and `admin:user` |
| Dependencies | Hash-locked for Python, `npm ci` for Node; audited on every push; CodeQL and Dependabot |

The database roles are in `ops/mongodb-access.md`, and what to do when something goes wrong is in
`docs/HANDOVER.md`.
