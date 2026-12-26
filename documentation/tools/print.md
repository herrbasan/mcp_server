# Print — MD-Blocks → PDF

Render MD-Blocks documents with the canonical `nui_wc2` renderer and print them
through headless Chromium. Pagination is reported as text — a page map and every
break target's page and position — and page images are made only for the pages
asked for. The tool owns pagination and output; it does not implement a second
Markdown or MD-Blocks renderer.

## Methods

### `print.render`

```json
{
  "path": "vita/vita_ai_change_manager_v4.md",
  "name": "vita-full-bleed",
  "style": "editorial",
  "breakBefore": ["berufserfahrung", "technologien", "kurzvita"],
  "pages": [1, 2]
}
```

Input is exactly one of:

- `path` — Markdown file, storage-relative or absolute. Relative media resolves
  against the file's directory, including parent-relative paths such as
  `../visuals/plate.webp`. The token-scoped source route stays below the storage
  root, or below the filesystem root of an absolute source outside storage.
- `markdown` — inline MD-Blocks source. `basePath` sets the relative-media base
  and defaults to the storage root.

Path-based renders also return a structured `ui` action:
`{ label: "Edit page breaks", url: "/print?path=<encoded-source-path>", mode: "preview" }`.
Chat surfaces can open the visual editor directly from the tool result. Inline
`markdown` renders omit the action because there is no source file to edit.

**The reply is text.** It carries a page map — for every page, what starts it,
how many break targets sit on it and where the last one starts — and the list of
break targets, each with its page and vertical position:

```text
pages     2 (594.96x841.92 pt)

Page map (2 pages; first target, targets on the page, position of the last):
  p1   3 targets  last at  14%  first  First page
  p2   2 targets  last at  16%  second  Second section

Break targets (5; page@position on the page):
  first         section    p1@7%  — First page
  h-ce7f6b68    heading     p1@7%
  p-1b298860    paragraph  p1@14%
  second        section    p2@16% — Second section
```

Read pagination from that, not from pictures: a page whose last target sits
low is nearly empty, a heading at the top of a page starts a new run, and a
break target's `page@position` says exactly where a break would land.

**Page images are made only when asked.**

- `pages: [n, …]` — rasterize these 1-based pages and attach them inline, for a
  visual check of specific pages. They are written to `pages/` as well.
- `preview: true` — also write every page as a PNG (at most
  `agents.print.maxPages`, default 100). Nothing is attached unless `pages`
  names pages.
- Without either, no page image exists: a long document costs two PDF passes,
  not one image per page.

`width` (320–3000 px, default 1240) is the raster width of those images.

Design and pagination controls:

- `style` — `editorial` (Segoe UI/navy), `minimal` (compact black-and-white), or
  `classic` (serif/traditional). All profiles are unshaded and can also be set
  through frontmatter `print.style`. Display typography gets lighter as it gets
  larger; heavy weights are reserved for small text.

- `breakBefore: ["section-id", "block-id"]` — force a break before existing
  MD-Blocks IDs. Also read from frontmatter `print.breakBefore`.
- `breakAfter: ["block-id"]` — force a break after existing IDs. Also read from
  frontmatter `print.breakAfter`. Caller arrays override the authored arrays.
- `sectionPages: true` — start every section on a fresh page. Also read from
  frontmatter `print.sectionPages`.
- An empty source block with `preset=page-break` forces a break at that point.
- `format` (`A4`, `A5`, `Letter`, `Legal`), `orientation`, and `margin` override
  the corresponding frontmatter `print` values. Margins accept one CSS length or
  `top`/`right`/`bottom`/`left` values in `mm`, `cm`, `in`, or `px`.

Unknown, missing, duplicate, or print-hidden break targets fail the render. The
result lists all available semantic IDs and their kind/preset/heading so the
next call can adjust breaks without guessing CSS selectors.

**Paragraphs are break targets too.** Besides sections, blocks and columns, every
plain paragraph gets a content-addressed ID (`p-<fnv1a>`) so a break can land
between paragraphs, not only at authored boundaries. The ID hashes the
paragraph's normalized text: it survives other paragraphs moving, and if the
paragraph itself is edited the ID disappears — the render then fails loudly with
that ID rather than silently breaking somewhere else. `breakBefore` accepts these
IDs exactly like authored ones.

### Where a break is reasonable

A page break belongs at the start of a self-contained flow unit, never inside one.
The renderer anchors exactly those units and skips everything else:

| unit | anchor | why it qualifies |
|---|---|---|
| section | authored `id` | a topic boundary |
| block / columns | authored `id` | a movable unit |
| heading | `h-<fnv1a>` | starts a run of content |
| paragraph | `p-<fnv1a>` | starts a thought |
| list item | `i-<fnv1a>` | an independent entry |
| quote, code block, table, figure, list | `u-<fnv1a>` | moves whole, cannot be torn |

Skipped, because a break there is not reasonable:

- **inside** an atomic structure — a quote, code block, table or figure. A list is
  not atomic: its items are separate units, so breaking between them is allowed;
- a block whose stylesheet says `break-inside: avoid`, and anything visibly boxed
  (border on both edges or a fill), so presets like `band` and `card` stay whole;
- the content immediately after a heading — that break would orphan the heading
  at the foot of the page (the heading itself is the spot for that position);
- directly after an explicit `preset=page-break` block — already broken;
- content that print styles hide (narration blocks, player controls) — it has
  no page position, so it is no target at all;
- before the document's first element — there is nothing to push down.

Text that NUI emits as a bare node rather than a `<p>` (text sitting tight
against the preceding block) is promoted to `p.nui-print-loose`, whose zero
margin leaves the printed result unchanged while making the line breakable.

`repeat=header` and `repeat=footer` chrome is moved into Chromium's real PDF
header/footer and repeats on every page. Chrome uses a light-gray full-bleed
surface reaching all four paper edges. Negative margins offset Chromium's native
inset while compensating padding keeps the text and body layout stationary. Two
footer paragraphs are laid out left/right. `{{page}}` and
`{{pages}}` inside chrome become Chromium's native `pageNumber`/`totalPages`
fields, so `Seite {{page}} von {{pages}}` is resolved while printing.

Chrome colours are **document-defined**, never a render argument:
frontmatter `print.chrome` takes `background` and `color` (any value
`CSS.supports('color', …)` accepts; quote hex values in YAML, since `#` starts a
comment). A configured `color` is the whole chrome's text colour — primary
header line, secondary header lines, footer labels and page numbers — while the
built-in defaults keep the muted `#737d84` for secondary lines. Documents
without `print.chrome` render exactly as before (`#e2e6e9` surface, `#58646c`
text, `#737d84` secondary). Borders, spacing, sizing and bleed are unaffected;
the resolved triple (`background`, `color`, `secondary`) is recorded in
`render.json` under `options.chrome`. An invalid colour, an unknown
`print.chrome` key, or a `chrome` render argument fails the render loudly
instead of emitting broken CSS.

Chrome is measured at the actual page width before printing. Top/bottom margins
are treated as minimums and grow to fit the chrome plus Chromium's native inset
allowance (`chromeInsetMm`, default 5 mm) and the body gap (`chromeGapMm`,
default 8 mm). Chrome requiring more than `maxChromeFraction` of page height
(default 0.35) fails loudly instead of clipping or colliding with the body. Growing a
margin can change pagination, so the normal preview loop still applies.

Multiple different header or footer scopes in one document fail loudly;
Chromium cannot represent per-scope global chrome in one PDF.

### `print.preview`

```json
{
  "path": "prints/20261103_2106_vita-full-bleed-test/document.pdf",
  "pages": [2, 3],
  "width": 1240
}
```

Rasterizes selected 1-based pages of an existing PDF and attaches the exact PNG
pages. Out-of-range pages fail. Use this for another look at specific pages
without rerendering the source.

## Visual page-break editor

Open `/print?path=vita/vita_ai_change_manager_v4.md` on the MCP server. The
editor shows the document's pages with a page rail that scrolls on its own.
**Breaking happens on the paper itself:** hovering a page reveals a dashed line
with a "Break here" handle at every spot where a section, block, or column
starts, positioned at that element's real vertical coordinate on the page.
Clicking a spot makes it the page break; clicking the line of an existing break
removes it.

One break per stretch of paper — a click drops any other break within 2.5% of a
page height of the spot (roughly 7 mm on A4), so a click never leaves two breaks
fighting over the same region. Break-before on a target and break-after on the
target above it
resolve to the same position, are drawn as one line, and are removed together.
The document's first target gets no spot (nothing precedes it, so a break there
would only produce an empty page).

Style, format, orientation, and section-per-page controls use the same render
loop. There is deliberately no separate document-tree editor.

**The paper is paginated in the browser.** The editor renders the document with
the same renderer and stylesheet the print path uses (`document.js` is shared by
both), then fragments it into page-sized CSS columns: one column is one page,
and a break is a column break. Nothing is printed and nothing is rasterized to
show a page. Every change therefore costs a layout, not a PDF: opening a
31-page illustrated book takes ~0.35 s, a 240-page document ~0.6 s, and a break
toggle ~60 ms on the book and ~0.5 s on the 240-page document (the flow is laid
out once for measurement and once per visible page). Style, format, orientation
and section-per-page re-render the document, because those are resolved when it
loads; breaks only move a class.

The page geometry is read from the layout itself — an element's first client
rect against its column — so a break spot is where the browser actually put the
element. The PDF is still printed by the server's Chromium, which is a different
engine instance, so **Save to document** compares the two: it saves, asks the
server for the pagination of the printed PDF, and says plainly when the PDF and
the preview disagree (page count, or how many targets moved). The PDF is
authoritative in that case.

**Save to document** updates only the frontmatter, preserving the Markdown body
and unrelated metadata:

```yaml
print:
  style: editorial
  format: A4
  orientation: portrait
  chrome:
    background: "#f4f5f6"
    color: "#000000"
  sectionPages: false
  breakBefore:
    - berufserfahrung
  breakAfter: []
```

The **PDF** button prints the deliverable for the pagination on screen — with
the original images — and opens it in a new tab; it is the only thing an editor
session writes to disk. Saves use the
source SHA-256 as a conflict guard; an external edit must be reopened rather
than overwritten. Remote clients must use storage-relative source paths.
Absolute source paths are accepted only from loopback clients.

**No page picture is ever made.** The paper is the document's own DOM, scaled
to the zoom; the page rail lists pages with the first break target on each. The
editor renders the visible pages plus one page of buffer, and nothing is
written or kept.

The editor REST surface is `POST /print/api/open`, `/verify`, `/pdf`, `/save`,
and `/close` under `/print/api/` (the listed names are the suffixes), plus
`GET /print/source/<token>/…` for the document's own media, which is confined
to the folder the document lives in. `open` reads the source and hands it over
without printing anything; `verify` returns the pagination the server's
Chromium prints (measurement only, no PDF); `pdf` prints the deliverable with
the original images. Editor output lives under
`prints/_editor/<session>/document.pdf`; abandoned sessions expire after six
hours of inactivity. Concurrent renders on one session fail with 409 instead of
racing over the same page.

### Hosted-app lifecycle notifications

A chat host may append `hostInstanceId` (opaque correlation only) and
`parentOrigin` to the editor URL. The origin must exactly match an entry in
`agents.print.parentOrigins`; otherwise host notifications stay off. The same
origins are emitted as a route-scoped CSP `frame-ancestors` on `/print` only.

After a successful source save **and** verification render, a hosted editor
prints the deliverable and sends:

```json
{
  "source": "workshop-app",
  "version": 1,
  "app": "print",
  "instance": "app_<opaque-host-id>",
  "type": "saved",
  "path": "vita/vita_ai_change_manager_v4.md",
  "sourceSha256": "<new-source-sha>",
  "pdfUrl": "/storage/prints/_editor/<session>/document.pdf"
}
```

`beforeunload` sends `type: "closed"` with the same correlation and optional path,
while the parent window is still reachable; `pagehide` continues to release the
editor session through the existing beacon.
Messages go only to the validated parent origin. The editor continues to call
only its own `/print/api/*` routes and never learns the chat conversation ID.
A failed parent/backend notification is reported separately from the successful
document save; if the verification render fails, the UI says the source was
saved but chat was not notified. Ordinary headless `print.render` calls create
no editor sessions or lifecycle events.

Every render is two Chromium passes of one loaded page.

1. **Geometry probe.** Images are hidden — `visibility` keeps their boxes, so
   pagination is unchanged — and tiny absolute-positioned text markers sit at
   the semantic targets. Being absolutely positioned they add no layout, so the
   probe paginates identically to the printed page. nConvert's `searchText`
   reads each marker's page **and** vertical position back out of the PDF text
   layer as character boxes (`searchText` matches character-by-character,
   skipping whitespace — PDFium reports 1px glyph runs space-separated, so
   contiguous string search finds nothing), and yields the page count and the
   physical page size. There is no page limit.
2. **Printed PDF.** Printed without the markers and with the images: the
   authored ones for `print.render`, display copies for the editor (below).

A page-count mismatch between the two passes fails loudly, and no PDF that
leaves the page contains markers. Set `PRINT_PROBE_PDF=<absolute path>` to keep
the probe PDF when a target cannot be located.

The probe is image-free because printing images is the expensive part: Chromium
embeds a decoded WebP or PNG bitmap losslessly, whatever its alpha. The book
document's 15 illustrations cost 5.9 s and 97 MB per print; the same print with
the images hidden takes 0.4 s and 0.4 MB, with all 247 marker positions
unchanged. Pagination therefore never waits for pictures.

## Output

Each render creates a unique folder under `prints/`:

```text
prints/<timestamp>_<name>/
  document.pdf
  render.json
  pages/            only when page images were asked for
    page-001.png
    ...
```

`render.json` records the source hash, resolved page options, explicit breaks,
semantic targets with their page and position, page count, physical page size
(`pageSize`, points), preview paths when images were made, cumulative phase
timings (`timings`, milliseconds since the render began) and renderer warnings.
A cold render adds `launch` (Chromium start), `load` (render page delivered and
parsed), `rendered` (NUI result ready) and `layout` (page ready to print, after
chrome fitting); every render records `pdf` (geometry probe printed),
`geometry` (targets located in the text layer) and `pdfFinal` (printed PDF), plus
`raster` when page images were made.

**A render session keeps one Chromium page alive for one document.** Loading it
— markdown parse, fonts, images — is the single largest cost, so a break-only
change reuses the loaded page, rewrites the break classes in place, and
re-prints; a warm render reports `timings.layout: 0`. Anything that changes
layout (source text on disk, `style`, `format`, `orientation`, `sectionPages`)
reopens the page, because those are baked in at load. Measured on a two-page
document: ~0.8 s cold, ~0.2 s warm. The editor holds at most four warm sessions,
evicting the oldest idle one, and closes the browser on `/print/api/close` or
after six hours idle.

Measured phases, two-page document with header and footer: Chromium launch
0.21 s, render page delivered and parsed 0.37 s, chrome fit 0.57 s, geometry
probe 0.69 s, targets located 0.69 s, printed PDF 0.78 s; a warm break toggle
then takes 0.21 s (probe 0.11, geometry 0.12, pictures 0.21). The 31-page
illustrated book (253 targets) opens in 3.5 s — 2.5 s of which is the one-time
preparation of display copies — and toggles a break in 1.5 s. A 121-page plain
document (2400 targets) opens in 3.3 s and toggles in 2.8 s, 1.3 s of it the
marker search, which grows with pages × targets.

No page image is made by default. `pages` names the pages to rasterize and
attach; `preview: true` writes every page. `width` controls their raster width
(320–3000 px, default 1240). Pictures of the five visible pages of the book at
1520 px take ~0.3 s after a render.

## Implementation and limits

- Renderer: `src/nui_wc2/NUI/nui.js` (`nui.util.markdownToHtml`) and
  `nui-theme.css`, vendored as a submodule.
- A loopback-only ephemeral HTTP server supplies the render page, NUI assets,
  and the current document's media. It never listens on a LAN interface.
- Chromium creates the PDF with backgrounds and CSS `@page` size enabled.
- PDFium rasterizes the actual PDF, not an approximate screen layout. It binds
  once per process, so rasterization runs in one long-lived worker that every
  job reuses; jobs are serialized, a job that exceeds `previewTimeoutMs` replaces
  the worker, and an idle worker exits after five minutes.
- **Display copies.** Large opaque raster images (1 MP and more, not one
  transparent pixel) are printed from a JPEG of the same pixel dimensions:
  Chromium embeds a JPEG source as it is and re-encodes anything else losslessly,
  which is what made an illustrated document cost seconds per print. Equal
  intrinsic dimensions are equal layout, so the page count of the printed PDF is
  checked against the probe and a mismatch fails loudly. The deliverable always
  prints the authored images.
- Content that print styles hide — narration blocks, player and slideshow
  controls — is neither a break target nor a marker host; naming it as a break
  target fails the render. Images are loaded eagerly and broken/refused media
  fails the render.
- `agents.print.maxPages` bounds `preview: true` — writing every page of one
  document — and defaults to 100; page count and the page map have no limit.
  `previewTimeoutMs` defaults to 120000. `chromeGapMm` defaults to 8,
  `chromeInsetMm` to 5, and `maxChromeFraction` to 0.35.
  `pdfiumModule` and `pdfiumPath` name the PDFium addon and its DLL directory in
  the nConvert engine installation. Both are required — the addon left this repo
  with the engine (2026-11-11) — and a missing one fails print's startup with the
  path in the message.

## Validation

```bash
npm run test:print
```

The smoke test renders real PDFs in one process and checks that a render
attaches no page image and writes only the PDF and sidecar unless pages are
named, that the reply carries a page map with page and position per target, and
that page count and size come from the PDF itself. It verifies source and caller
breaks by page count, named-page and every-page images, native page fields and
bleed chrome, margin growth for a tall header, and the excessive-chrome,
unknown-target, invalid-style, and out-of-range failures. It locates semantic
targets to exact pages and vertical positions, verifies that mapping markers are
absent from the delivered PDF, and renders a 121-page document with a complete
page map. The editor is exercised over HTTP and in a real browser: open
hands back the source without printing, the document media route serves the
document folder and refuses to leave it, verification returns the pagination the
backend prints without producing a PDF, the deliverable is written only when
asked for, and save persists frontmatter breaks. The browser run checks that the
editor shows the printed page count, that the paper is the document's own DOM
rather than a picture, that no page picture or server render is ever requested,
and that a break toggle repaginates in the page.
