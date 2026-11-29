# Research scraper layer

Two different jobs live in this folder. Keep them apart.

## Search engines (`*-adapter.js`)

`research.topic` calls one adapter per selected engine; `src/agents/research/index.js`
owns the `ENGINE_SEARCH` map and the default set (`google`, `bing`, `duckduckgo`).

```
google-adapter.js      → google.com/search?q=…&hl=en&gl=us
bing-adapter.js        → bing.com/search?q=…&setlang=en   (ck/a redirects decoded)
duckduckgo-adapter.js  → duckduckgo.com/?q=…&ia=web
engine-block.js        → EngineChallengeError + assertNotChallenged()
```

Rules every adapter follows:

- **Navigate to the results URL directly.** Driving the homepage form (type,
  wait, Enter, `waitForNavigation`) is what broke Google: the page parked on
  `google.com` until the 15 s timeout and the failure was invisible (issue #93,
  2026-11-27).
- **An empty extraction is not automatically "no results".** Call
  `assertNotChallenged(page, engine, markers)`; it checks structural selectors,
  then body text, then the URL, and throws `EngineChallengeError` naming the
  engine and the matched evidence. Selectors are checked first because the
  shared profile renders German and English body markers miss a localised modal.
- **The UA's product token matters.** DuckDuckGo walls `HeadlessChrome/<v>` and
  serves the same request from `Chrome/<v>` (probed 2026-11-27). The browser agent
  aligns that token in `applyHeadlessIdentity()` before a page navigates; adapters
  must not set their own UA.
- **Poll for results, bounded.** Server-rendered results usually land with
  `domcontentloaded`; the adapters re-extract for up to 5 s before giving up.
- **Always `close()` the page in `finally`.** A page per search, never closed,
  grew the shared profile into ~50 restored tabs (2026-10-14).

## Page scrapers (`index.js`, `google-search.js`, `generic.js`)

`ScraperRegistry` routes a URL to a site-specific scraper or the generic one.
This is the older path, kept because `content-extractor.js` uses it; the live
research pipeline converts with `htmlToMarkdown` instead. Adding a scraper:
implement `{ name, domains, canHandle(url), scrape(url, page) }` and register it
in `index.js` before `GenericScraper`.

Do not describe the homepage-typing flow here again — it was removed because it
produced zero results with no error.
