# usage-monitor — provider subscription usage

Reference documentation for the usage-monitor agent. Last verified 2026-12-22
against `src/agents/usage-monitor/index.js` and a live cycle.

## What it is

A collector that reads each LLM subscription's remaining quota and folds it into
ONE normalized snapshot for the localweb2 dashboard. Runs on a 10-minute timer
(`agents.usage-monitor.intervalMinutes`), writes
`data/usage-limits.json`, served by the MCP server at `GET /usage-limits.json`
and proxied by localweb2 at `/api/usage-limits`.

```json
{ "updatedAt": "...", "providers": { "<name>": { "windows": [...] } }, "stale": ["gemini"] }
```

Window kinds: `5h` | `weekly` | `tpm-day` | `monthly` | `pool`.
A window carries whichever of `usedPct` / `used`+`limit` / `remaining` the
provider actually exposes, plus `resetAt`, `unit`, `note`, and `primary: true`
on the ones the card shows first. A provider that failed this cycle keeps its
last-good windows marked `stale: true` with `staleError` and `staleSince`, so
the card shows the reason instead of hiding the last known figures.

## Tools

- **`usage_scan`** — run a cycle now, bypassing the timer; returns the snapshot.
  ~9 s and opens browser profiles — not for a routine glance.
- **`usage_status`** — timer state, last run + duration, per-provider
  last-success age and last error. Read-only.
- **`usage_snapshot`** — **the quotas as of the last cycle**, read straight from
  `data/usage-limits.json`, no scrape. One line per provider (`kimi: 5h: 2% ↻
  12-22 20:08 · weekly: 3% ↻ 12-27 13:08 · pool: 8.29/100 USD`); the header
  names the cache age, `stale` providers are listed. ~30 tokens.

  It exists so a model can *know what the dashboard shows*: localweb carried
  these numbers all day, but no tool read the cache. Both chat prime
  directives call it at session start — to pick a model (a provider at 95 %
  weekly is not the one to hand a long job) and to treat a quota as the first
  suspect when a provider is slow or refusing.

## Renewing sessions

`node scripts/usage-login.mjs [provider…]` (default `gemini kimi anthropic`,
optionally `minimax openai`) opens ONE visible window on the monitor's own
profile — the only path that survives 2FA, captchas and bot checks — with one
tab per provider, and **verifies each session itself** before closing: the
Gemini account identity plus a rendered rate-limit table, Kimi's
`GetSubscriptionStats` RPC, Anthropic's `current_spend` endpoint. It never
re-navigates a tab (that yanks the page out from under a sign-in) and exits
non-zero naming whatever is still unverified after
`USAGE_LOGIN_TIMEOUT_MIN` (10). The closed prompt to "tell the agent when
you're done" is gone — the verification is the done signal, and a window
closed early is reported as such instead of being discovered by the next
failed cycle.

`scripts/gemini-login.mjs` remains the Google-only path; it does the same
identity check but cannot verify the other providers. `data/usage-login.html`
is the human-facing landing page listing all six browser providers — useful
when every session is gone at once, since the script only opens the ones you
name.

Gemini only needs any of this on the `scrape` route. With `source: "gcp"` there
is no browser session to renew.

## Extraction routes

Browser providers run on the monitor's OWN Chrome profile
(`data/chrome-profile-usage`, port 9223 — see `profiles.js`) via CDP
attach-or-launch, so the logins Dave established persist and a scrape cannot
sign out the browser agent's `shared` profile (2026-11-02 split). A headless
launch strips `Headless` from the UA (OpenAI's Cloudflare gates on it).

Key-based routes answer an API key without a browser: z.ai, deepseek and
openrouter always did; gemini (`gcp`), minimax (`api`), kimi (`api`) and openai
(`api`, org admin key) joined them on 2026-12-05. **anthropic** is the last
browser provider, and on an individual org it has to be: Anthropic only issues
Admin API keys to Console *team* organizations (`Herrbasan's Individual Org`
cannot create one), and converting creates an org that would not carry the
existing spend. Its console route also carries what the admin API would not —
the self-selected spend limit and the prepaid-credit balance.

| Provider | Route | Notes |
|---|---|---|
| kimi | direct REST with gateway key (`api.kimi.ai/coding/v1/usages`) since 2026-12-05; `agents.usage-monitor.kimi.source: "browser"` uses the console RPC with the localStorage token | `usages.limit_5h`/`limit_7d`/`limit_month_total`/`limit_month_code` carry pre-computed ratios, `booster_wallet` is micro-currency (amountLeft ÷ 1e8); the monthly credit ratio is console-only. Shape changed live 2026-12-24: migrated plans drop `limit_7d` and add `limit_month_total` + `limit_month_code`; `limit_5h` is the one required window |
| z.ai | direct REST, gateway key (`api.z.ai/api/monitor/usage/quota/limit`) | no browser since 2026-11-10 — the session route needed a human login and died logged-out on 11-08 |
| minimax | direct REST with gateway key (`api.minimax.io/v1/token_plan/remains`) since 2026-12-05; `agents.usage-monitor.minimax.source: "browser"` uses the console cookies instead | API reports remaining percent (used = 100 − remaining) and plan windows only — the M Plan credit balance is console-only, which is the one reason to switch to `browser`; weekly only when status ≠ 3 |
| deepseek | direct REST, gateway key | balance only |
| gemini | `source: "gcp"` (active since 2026-12-05): BigQuery billing export + Cloud Monitoring quota series — no browser. `source: "scrape"`: DOM scrape of the AI Studio rate-limit table + spend page | selected by **account identity** on the scrape route, not by `/u/N` — see below |
| openrouter | direct REST, gateway key | |
| openai | org admin key → `api.openai.com/v1/organization/costs` (daily buckets) since 2026-12-05; `agents.usage-monitor.openai.source: "browser"` scrapes the `$X / $Y` span | key lives in `USAGE_MONITOR_OPENAI_ADMIN_KEY` (.env), limit is `openai.monthlyLimit` — the API reports spend but not the console budget; today's spend appears only after the day closes |
| anthropic | console JSON: `/api/organizations/<org>/current_spend`, `/spend_limits`, `/prepaid/credits` | all amounts in cents. `anthropic.source: "api"` exists but is unusable on an *individual* org — Anthropic only issues Admin API keys to Console team organizations, and a new org would not carry existing spend |

## Gemini — Google Cloud route (`source: "gcp"`)

The scrape depended on a live Google session, and that session expires every few
days (88 consecutive failures by 2026-12-05, each one a "verify it's you" wall no
automation passes). The figures it read are Google Cloud data, so the monitor
reads them where Google publishes them.

| Figure | Source | Why that one |
|---|---|---|
| Spend this month | BigQuery billing export, one SQL query | The only public source of cost. `cloudbilling` v1 and v1beta have no spend method (checked against both live discovery documents, 2026-12-05), and the Budgets API returns the cap but never the consumption. |
| Monthly cap | `agents.usage-monitor.gemini.monthlyLimit` (config) | AI Studio's "Project Spend Cap" is AI-Studio-side, not necessarily a Cloud Billing budget, so there is nothing to read it from. One number, rarely changed. |
| RPM/TPM/RPD usage | Cloud Monitoring `serviceruntime.googleapis.com/quota/{rate/net_usage,allocation/usage,limit}` for `resource.type="consumer_quota"`, `resource.labels.service="generativelanguage.googleapis.com"` | Google publishes no per-model rate-table API; quota series are coarser — per `quota_metric`, not per model. Advisory: the card hides Gemini's `tpm-day` window. |

Setup, once:

1. In the project that owns the Gemini API key: IAM → Service accounts → create
   `usage-monitor`; grant `roles/bigquery.dataViewer` + `roles/bigquery.jobUser`
   on the billing-export project and `roles/monitoring.viewer` on the Gemini
   project. Add a JSON key, save it as `.secrets/usage-monitor-gcp.json`
   (gitignored).
2. Billing → Billing export → BigQuery export → enable **Standard usage cost**
   (create a dataset in the same project). Google writes the table
   `gcp_billing_export_v1_<billing-account-with-underscores>` on its **first
   daily export run**, so for up to 24 h the probe reports it as not found —
   that is a wait, not a misconfiguration.
3. Copy the table id (`project.dataset.gcp_billing_export_v1_<BILLING_ACCOUNT>`)
   into `agents.usage-monitor.gemini.billingExport.table`.
4. `node scripts/probe-gemini-gcp.mjs` — the pre-flight gate. Each hop is named
   (key, token, table, Monitoring series, extractor) and it exits non-zero until
   all of them pass.
5. Restart the server so the running agent loads the code, then `usage_scan`.

```json
"gemini": {
  "source": "gcp",
  "credentialsPath": "D:\\DEV\\mcp_server\\.secrets\\usage-monitor-gcp.json",
  "monthlyLimit": 150,
  "currency": "EUR",
  "rateLimits": true,
  "billingExport": {
    "table": "gemini-prod.billing_export.gcp_billing_export_v1_01E8B7_BC1F3B_6D0E1F",
    "serviceDescription": "Generative Language API",
    "basis": "gross"
  }
}
```

`projectId` and `billingExport.spendProjectId` default to the service account's
own project; `billingExport.queryProjectId` names the project billed for the
query job (defaults to the spend project). `basis` selects the meter: `gross`
(list cost — what a spend cap guards) or `net` (after credits — what the invoice
says); the other value rides along in the window's `note`.

Failures are explicit and never silent: a missing key names its path, a key that
mints but cannot read Monitoring names the IAM grant, an export table with no
rows for the month lists the services it *does* hold, and a currency that
differs from `currency` is refused instead of converted.

`source` is a deployment decision, not a fallback — with `"gcp"` the browser path
is never attempted, and a broken GCP setup reports its own error instead of
quietly scraping.

## Gemini — the account owns the project, not the URL (scrape route)

The AI Studio rate-limit table renders per **Google Cloud project**, so which
account is signed in is the whole game. Two accounts share this profile and they
**coexist** — that is Google's multi-login, exactly what the account chooser
offers: adding `david@raum.com` does not evict `herrbasan@googlemail.com`.
Measured 2026-10-14 with both signed in:

| index | account | AI Studio |
|---|---|---|
| `/u/0` | `herrbasan@googlemail.com` | no project (the search/scraper account) |
| `/u/1` | `david@raum.com` | rate-limit table, project `gen-lang-client-0971375197` |
| `/u/2`, `/u/3` | funnel to `/u/0` | — |

Which index each account gets is assigned by sign-in order, so it must not be
hardcoded: the committed code used `/u/1`, a later session changed it to `/u/0`,
and both were guesses that fail the other way when the sessions change. With a
single account signed in, every index resolves to that account (measured then:
`/u/0 … /u/3` all landed on `/u/0` with the same email — which is why "it's
either u1 or u2" cannot be answered from the URL alone).

So the extractor selects **by identity**: `agents.usage-monitor.geminiAccount`
(config.json, currently `david@raum.com`; `USAGE_MONITOR_GEMINI_ACCOUNT` in
`.env` overrides it for ad-hoc runs) names the account it needs, it walks
the indices reading the account each page actually shows, and it uses the one
that matches. The current AI Studio UI hides the account switcher from
`innerText`; identity comes from `.account-switcher-button`'s
`aria-label`/`textContent`, with the old visible-body text as a fallback. A
mismatch does not fall back to whatever account happens to be signed in — that
fallback is exactly what made the 2026-10-13/14 failures look like a selector
problem while the monitor was quietly reading an account with no project.

A TPM cell may be `0 / Unlimited`. That row is emitted as `usedPct: 0`,
`limit: null`, `unlimited: true`; no numeric cap is fabricated. Numeric rows
keep the usual `used` / `limit` / `usedPct` shape.

If the account is not signed in, the cycle fails with the probed list
(`/u/0: <email>; /u/1: …`) and one of two remedies:

| Path | How | When |
|---|---|---|
| Visible | `node scripts/gemini-login.mjs` | Always works. Opens a real Chrome window on the monitor's usage profile, waits for you to finish the Google sign-in, verifies the table renders, closes. The session persists in `data/chrome-profile-usage`, so it survives restarts. |
| Automated | `USAGE_MONITOR_GEMINI_PASSWORD` in `.env` | Convenience only. Tried at most **once per process**, and only when the account is absent. Google decides: a 2FA/device prompt, a captcha, or "this browser may not be secure" ends as a loud named failure, never a retry loop. Changing the password needs a server restart (dotenv loads at boot). |

History worth keeping: the 2026-10-10 `ERR_TOO_MANY_REDIRECTS` loop on
`accounts.google.com` was cleared by wiping Google cookies from the shared
profile on 2026-10-13 (full profile backup at
`data/chrome-profile-backup-20261013-234000`). **That wipe is what signed the
provider account out** — Gemini had actually been healthy that evening (`ok (2
windows)` on every cycle from 22:19 to 23:33), and the session it removed was
the one holding the project. Nothing else logs the provider out: browser
research and the scraper run read-only pages in the same profile and were
measured before/after a full Google-path research run with both sessions
unchanged. The backup now carries the same single account, so it is not a
restore source.

Search automation also lands on `/u/0` — the *default* account — so the
provider session at `/u/1` is structurally insulated from anything Google
decides to do about bot-like search traffic. That is the practical argument for
keeping the split rather than merging the accounts.

Diagnostic for any "did X log us out?" question:
`node scripts/check-google-sessions.mjs --profile=usage` — prints Chrome's account record, the
account each `/u/N` resolves to, and whether its rate-limit table renders.

## Traps already paid for

- **The Anthropic console is localized.** The shared profile renders it in
  German, where figures arrive as `17,35 $` and the limit line reads
  `von 50 $ Limit · wird am 1. Nov. zurückgesetzt` — every English regex missed.
  Worse, `span.text-primary.text-3xl` is shared by the credits badge and the
  spend metric, so `querySelector` returned the credit *balance* as the month's
  spend (35% reported where the console said 1%). Both faults are gone now that
  the numbers come from the console's own JSON, in cents, with an ISO reset.
- **Never read a provider dashboard's formatted figures when it has an API.**
  Locale, DOM order and class churn are three independent ways to be silently
  wrong; the JSON the dashboard itself fetches has none of them.
- **Zero is a real value.** proto3 JSON omits zero-valued fields (z.ai, kimi),
  so an absent ratio means 0% used, not missing data.
- **z.ai reports failure inside an HTTP 200.** `api.z.ai` returns status 200
  whatever the credential: a dead token arrives as
  `{"code":401,"msg":"token expired or incorrect"}`. Check `code`, not `res.ok`
  (measured 2026-11-10 during the logged-out episode).
- **A browser session is a login, not a credential.** The z.ai path scraped a
  token out of `localStorage`, so expiry of a session meant 30 h of failed
  cycles and a human re-login; the same endpoint answers the gateway's GLM key,
  so z.ai is now a direct-API provider like deepseek. Prefer a key wherever the
  provider issues one — a scrape's failure mode is "nobody was at the keyboard".
- Failure captures (`data/usage-monitor-debug/`, URL + body text + screenshot)
  are kept at the newest 30 per provider.
- **An account's absence is not a selector error.** Gemini spent 43 cycles
  reporting `Waiting for selector \`table\` failed` while the real cause was a
  signed-out account; the page said so the whole time. Read the page's own
  state before waiting on a selector that cannot appear.
- **Test the hostname, not the URL.** Google's sign-in pages carry
  `continue=https://aistudio.google.com/…`, so `/aistudio\.google\.com/.test(url)`
  is true for a password prompt sitting on `accounts.google.com` — that read a
  sign-in form as a signed-in scrape (2026-10-14).
- **The shared profile accumulates tabs.** Chrome restores the previous session
  on launch, so a pile created once keeps coming back — the browser agent sweeps
  its own *visible* launches, which left every headless launch (one per cycle)
  carrying it. The collector now closes restored tabs on any launch it made
  itself; an attached browser is never touched.
- Cycle verification without the server or a timer:
  `node scripts/dry-run-usage-monitor.mjs [geminiAccount]`.
