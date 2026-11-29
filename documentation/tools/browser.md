# Browser & Research agents

Reference documentation for headless web automation and web research. Last
verified 2026-11-27 against `src/agents/browser/`, `src/agents/research/`,
and their `config.json` files.

## Browser agent (`src/agents/browser/`)

Puppeteer-based headless Chrome with persistent sessions. 15 tools under the
`browser.*` method namespace. Fourteen drive a session (`browser.session_create`,
`browser.goto`, …); the fifteenth, `browser.fetch`, deliberately does not.

### Engine & lifecycle

- **Connect-first**: `puppeteer.connect({ browserURL: 'http://localhost:9222' })`
  attaches to an already-running Chrome and reuses it; otherwise launches with
  `--no-sandbox`, `--disable-blink-features=AutomationControlled`,
  `--remote-debugging-port=9222`, `--user-data-dir=data/chrome-profile`.
- **Ownership matters.** `browserOwnedByUs` records whether this process launched
  the browser. Shutdown and the idle timer only `close()` a browser we started;
  one we merely attached to is `disconnect()`ed, because Puppeteer's
  `browser.close()` on a connected browser kills the remote process — which would
  take down whatever owns it.
- **Initialisation is serialised** (`browserInitPromise`): the search adapters run
  in parallel and so do the first scraper pages, so several callers can see
  `browser === null` at once. Without the guard the loser of the race dies with
  Chrome's "the browser is already running for <profile>".
- Default viewport **1280×1280** (agent-local config `defaultViewport`; the
  root config's `agents.browser.viewport/userDataDir` are **dead config** —
  never read). Default UA `Chrome/120.0.0.0`, `Accept-Language: en-US,en;q=0.9`.
- **Idle timers**: browser closes after 5 min idle (only when zero sessions);
  individual sessions close after 10 min idle. Visible (`visible: true`)
  sessions close the whole browser on expiry.
- **Launch-time tab sweep** (`closeLeftoverTabs`). A fresh launch closes every
  page target it did not create, then keeps one blank tab (closing the last tab
  quits a headed Chrome). Two leaks make this necessary: a profile whose
  `exit_type` is `Crashed` hands its whole tab pile back on the next launch, and
  pages opened over a *different* CDP connection in this process — the usage
  monitor attaches separately — never reach `activePages` or the
  `targetcreated` log (2026-10-14: 43 page targets destroyed at once, only 20
  ever logged as created). Unswept, the pile compounds: a visible window opened
  with ~50 stale tabs. The sweep runs **only on launch** — when the agent
  merely connects, the pages belong to whoever is already running. Idle shutdown
  sweeps before `browser.close()` for the same reason: Chrome records open tabs
  as its last session.
- **Sweeper's boundary — tabs, never the profile.** A page holds no session
  state; logins and tokens live in the profile's cookie/local-storage stores, so
  sweeping tabs cannot sign anything out. Deleting profile *files* can and did:
  wiping the profile's Google cookies (2026-10-13) signed it out of every Google
  service, which made both search engines serve bot walls and broke
  `research.topic` until the profile was signed back in. Clean up tabs; never
  clean up `data/chrome-profile`.
- Pages auto-recreate on next use if closed; viewport restored.
- Retry helper: 3 attempts, exponential backoff (500 ms base); hard errors
  (unknown session, navigation failed) short-circuit. Per-tool overrides:
  goto 2/1000 ms, click 2/300 ms, fill 2/500 ms.

### Tools

| Tool | Key args (defaults) | Notes |
|---|---|---|
| `browser.fetch` | `url*`, `scope?`, `maxLength?` (0), `minChars?` (0), `name?`, `dir?` ('fetch'), `prefer?` ('browser') | **Renders by default.** Fetches the URL in Chrome, converts via `htmlToMarkdown`, writes to storage, returns the coordinates — never the body, never truncated. `prefer: 'http'` skips Chrome and is only for resources that are not pages (sitemap.xml, llms.txt, raw JSON/XML), where rendering would wrap the resource in a viewer document. Non-HTML responses are stored byte-for-byte with their own extension and no frontmatter (that would corrupt JSON); binary content-types are rejected. Block/challenge pages are detected and refused rather than stored. Files land at `<dir>/<host>/<slug>.md`; re-fetching is idempotent. |
| `browser.session_create` | `viewport? {width,height}`, `userAgent?`, `visible?` | Returns `{sessionId, visible, pageUrl}`. |
| `browser.session_list` | — | `[id][VISIBLE] url (age)`. |
| `browser.session_metadata` | `sessionId*` | URL, title, viewport. |
| `browser.goto` | `url*`, `waitFor?` (CSS, 15 s), `timeout?` (30 s), `retries?` (2) | `waitUntil: 'load'`. |
| `browser.content` | `mode?` text\|html\|markdown\|screenshot, `scope?`, `maxLength?`, `minChars?` | text: Readability textContent, whitespace-collapsed, **50 000 char cap**. markdown: real CommonMark via `htmlToMarkdown` (headings, fenced code with language, GFM tables) — **no cap by default**, `maxLength` truncates at a block boundary; `scope` `auto`\|`article`\|`document`; conversion failure returns `isError: true`, not raw text. html: **100 000 char cap**; screenshot: full-page PNG as image content. Extraction failure returns raw first 5 000 chars. See `documentation/html-to-markdown.md`. |
| `browser.click` | `selector*`, `waitAfter?`, `mode?`, `retries?` (2) | |
| `browser.fill` | `fields* [{selector,value}]`, `submit?`, `waitAfter?`, `retries?` (2) | Clears via input event first; submit waits navigation (networkidle2, 15 s). |
| `browser.type` | `text?`, `key?`, `selector?`, `delay?` (0 ms/keystroke), `keystrokes?` | Named keys: Enter, Tab, Escape, arrows, Backspace, Delete, Home, End, PageUp, PageDown. |
| `browser.evaluate` | `script*`, `waitFor?` | Expression first, statement fallback on SyntaxError. |
| `browser.scroll` | `direction?` (down), `amount?` (500 px) | |
| `browser.inspect` | `selector*`, `screenshot?` | 5 s wait → tag/id/classes/attrs/text(200)/rect/visible/disabled + optional clipped screenshot. |
| `browser.console` | `sessionId*` | Drains the per-session console/pageerror buffer (each capture has type+text+location). |
| `browser.wait` | `selectors?` (OR race), `text?`, `urlPattern?` (regex), `condition?` (JS expr), `timeout?` (15 s) | No condition → error. |
| `browser.session_close` | `sessionId*` | |

Caveats: `offsetParent`-style visibility tricks don't apply (no shadow DOM
anywhere in this stack); fixed-position elements break `offsetParent !== null`
checks — use bounding rects. `browser.research` in the method map is an alias
for `research.topic`, not a browser tool.

### Gotcha — "the browser is already running for <profile>"

On Windows that message does not mean a browser is running. Puppeteer raises it
from its launch `catch` whenever a launch failed **and** a file named `lockfile`
exists in the profile directory (Puppeteer's `BrowserLauncher`). `lockfile` is
Chrome's process singleton, removed on a clean exit — but a hard-killed process
leaves it behind, so an orphaned run poisons every later attempt.

Diagnose before deleting: `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"`
and check whether any command line contains the profile path. If none does, the
lock is stale and `data/chrome-profile/lockfile` can go. If one does — the MCP
server's own browser, for instance — delete nothing; either use the running
browser (connect-first now reuses it) or stop the server first.

Bot-wall detection in `browser.fetch` (`detectBlockPage`) matches high-precision
phrases in the converted text (`just a moment...`, `attention required!`,
`verifying you are human`, `vercel security checkpoint`, …). Deliberately not a
substring test for `captcha` — Wikipedia's ordinary JSON article contains that
word, and a false positive turns a good fetch into an error.

### Exported seam for other agents

`init(context)` returns `{ getPage(), fetch(url) }` — research borrows pages from
the shared browser: `getPage()` → `{page, markUsed(), close(delay)}`;
`fetch()` navigates to networkidle2 (30 s), returns full HTML, leaves the page
alive 15 s.

`init()` also captures `agents.storage.{root,uncShare,publicUrl}` for
`browser.fetch`, and stores the returned object in `internalApi` so the fetch
tool can acquire a page for its Chrome fallback.

Note: `fetch()` on this seam has no callers. `browser.fetch` is the supported
way to retrieve a page; the raw seam is left in place for page-borrowing only.

## Research agent (`src/agents/research/`)

One tool: `research.topic` (`research_topic`) — deep multi-source web
research. `dependsOn: ["browser"]`; scrapes through the browser agent's page
pool.

Args: `query*`, `engines?` (default `['google','bing','duckduckgo']`), `max_pages?`
(default **5**).

Engine ids: `google`, `bing`, `duckduckgo`. All three run in parallel by default.

DuckDuckGo's wall was **not** a permanent ban — it keyed on the literal
`HeadlessChrome` product token in the UA. The same profile in a headed window
returned 10 results while the headless instance got the "select all squares
containing a duck" modal, with `navigator.webdriver` false, 5 plugins and the
same engine version on both. `applyHeadlessIdentity()` in the browser agent
(`src/agents/browser/index.js`) now rewrites only that product token, and reads
platform/architecture/bitness/platform-version off the running engine (one https
probe) so the UA-CH metadata stays self-consistent. UA token only → 10 results,
no modal (probed 2026-11-27).

**Bot-detection evasion is allowed** (2026-11-27). The rule is not "don't spoof",
it is "don't contradict yourself": a claim that disagrees with the engine's own
TLS/JS fingerprint gets flagged harder than the honest default (Cloudflare,
2026-09-26). So the UA token is rewritten while the version, platform and
architecture stay real, and UA-CH is rebuilt from the engine's own values. Any
*further* evasion — stealth plugins, canvas/WebGL noise, cookie warming — is fair
game as long as it stays self-consistent and nothing illegal is done.

A challenge can still return under volume. Every adapter distinguishes *no
results* from *a challenge*: an empty extraction is checked against structural
markers first (`[data-testid="anomaly-modal"]`, `form[action*="consent"]`,
`input#captcha-form`), then body text, then the URL (`/sorry/`). Selectors lead
because the profile renders German and English body markers never matched the
modal that was present in the DOM. A challenge raises `EngineChallengeError`
naming the engine, the matched evidence and the URL.

Both adapters navigate **straight to the engine's own results URL**
(`google.com/search?q=…&hl=en&gl=us`, `bing.com/search?q=…&setlang=en`) and
extract from the server-rendered DOM. The earlier Google flow loaded the
homepage, set the search box value, dispatched `input` and pressed Enter, then
`waitForNavigation` — which left the page parked on `google.com` for the full
15 s navigation timeout, produced no results and threw no visible error. Bing's
organic links are `bing.com/ck/a?u=a1<base64url>` redirects; the adapter decodes
them so citations and URL ranking see the real target.

Pipeline (streaming-research.js):

1. **Search**: selected engines in parallel (15 s timeout each), allSettled,
   URLs deduped. A rejected engine is **reported, not dropped** — it is listed
   under *Search engines that failed* in the report, and when every engine fails
   the tool error names each one's reason instead of "returned no URLs". Each
   adapter `close()`s its page in a `finally` — results are plain objects, so the
   page is finished the moment extraction returns. Leaving them open leaked a tab
   per search, and those pages were the bulk of the restored pile that grew into
   ~50 stale tabs in the shared profile (2026-10-14).
2. **Prioritize** heuristically: docs/api/reference URLs +100, StackOverflow
   questions +90, GitHub issues +85 / discussions +80, github.blog +70,
   dev.to +50, Wikipedia +45, Medium +40, query words in URL +20 each, app-
   store pages −100, short-path noise −30. Keeps `max_pages × 2`.
3. **Scrape**: `getPage()` → domcontentloaded (15 s) → `htmlToMarkdown`
   (`maxLength` 50 000 per source) → page released after 5 s linger.
   `scrapeTimeout 10 s`, `maxConcurrent 5`, `maxTotalTime 60 s`. A block page is
   refused here too — summarising a challenge wall produces confident nonsense —
   and **every source that did not make it is recorded with its reason** and
   listed at the end of the report as *Sources not retrieved*. A synthesis over
   four of seven sources used to read exactly like one over all seven.
4. **Synthesize** (gateway task `synthesis`): report with `[Source N: url]`
   citations; partial synthesis streams every 3 pages.
5. **Evaluate** (task `analysis`): confidence assessment appended.

The converter replaced the old `scrapers/content-extractor.js` cascade
(readability → semantic → density → fallback, which returned Readability
`textContent` and flattened code blocks and tables). The file is still on disk
for the archived `web-research-ref.js`; nothing live imports it.

Sources truncated at the per-source cap are listed in the report alongside the
failures, so the cap is visible rather than invisible.

Known dead weight (documented for archaeology, do not build on it):
`web-research-ref.js` (unreachable legacy job system), the root config's
`agents.research` section (maxPages/maxDepth/timeout/searchEngines — never
read), prompts `query_optimization/source_ranking/merge` (loaded, unused).
