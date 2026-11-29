# Image Tools

Image generation with dual dispatch — nGen's service API for local COOLKID
models (rewired 2026-11-29, replacing the gateway roundtrip for those ids),
the LLM Gateway for cloud models — with automatic variant rendering into
MCP storage. Added 2026-09-25.

> **`image.ingest` is unproven: no tool-returned image has been verified to reach
> the model.** Measured 2026-10-20 in VS Code 1.142 — a blind test (a diagram never
> described in the session) could not be read after ingestion on either the
> gateway or the deepseek provider, and `view` on a PNG gave nothing. A **pasted**
> image does reach the model. See `vision.md`. Keep this tool only while it is
> being tested; if the crop/magnify path never proves useful, remove it.

## Methods

### `image.ingest`

`{ source* | sources*, max_dimension?, format?, quality?, region?, upscale?, label? }`

Returns an existing image as an MCP image block so a caller can look at it.
Bounded: ≤4 sources, 24 MB per source, ≤4 MB of base64 per block (halved again
rather than truncated), and paths resolved against the storage root plus
`agents.image.ingestRoots` — without that, it is an arbitrary-file-read tool.

`region {x,y,w,h}` crops in **source pixels**, before any resize; it is for
reading one label band of a chart at a time. `upscale` is honoured for SVG (nMedia
re-renders it larger) and refused for bitmaps, which the metadata says out loud.
`format` defaults to **png**, the block format the client accepts most reliably.

nMedia's limits shape the order of operations: `max_dimension` is a target for an
SVG but only a cap for a bitmap, crop and resize do not combine in one call, and
`region` is fractional internally — so an SVG is rendered at the working size
first, the region is cut from that raster, a bitmap is only ever shrunk, and the
fractions are computed from the source size.

### `image.generate`

`{ prompt*, name?, references?, model?, size?, aspect_ratio?, seed?, extra_body? }`

`size` (`"WxH"`) is forwarded upstream as exact pixel dimensions
(`width`/`height` + `size`, never snapped or discarded) — 4K requests arrive
as 4K and custom ratios (e.g. `1920x960`) keep their composition.
`aspect_ratio` (`"W:H"`) is a composition preset validated against the
model's declared ratios; when given alongside `size` the explicit resolution
is preserved and the ratio rides along as metadata.

**Dispatch.** The split is purely lexical (issue #98): bare model ids stay
on the gateway's cloud routing — **cloud entries own their exact names**,
so `minimax-h3-image` and `krea-2-image` always reach the paid cloud
models even though nGen serves same-named/similar checkpoints locally,
and nGen being down can never block cloud. Local nGen renders on COOLKID
are addressed explicitly as `coolkid-<service id>`: the tool discovers
nGen's list live per call (`GET /v1/models` — never a hardcoded copy),
submits `POST /v1/jobs`, polls to a terminal state (progress logged, MCP
progress notifications when the client asked for a token), fetches the
artifact bytes from `/files/...`, and renders them through nMedia into
the variant set under `images/`. The alias is handled by the tool, not
by gateway entries, so it survives the gateway's `coolkid-*` retirement.
A `coolkid-*` id nGen doesn't serve fails against the live list instead
of routing a typo to a paid cloud model; a bare id that only nGen serves
fails with the gateway's live cloud list and its `coolkid-` alias named —
never silently rerendered locally. The gateway's default `imagegen` task
applies when `model` is omitted. The result text and sidecar record the
backend (`backend: "ngen" | "gateway"`, plus `ngen.jobId` for local
renders), so the selected backend is always explicit.

**nGen service behavior.** The one-GPU residency gate locks the card to
the model with queued/running work: a cross-model submit answers 503
(`activeModel`, `Retry-After`) and is surfaced as guidance naming the
holder ("retry in ~Ns or switch models") — never retried behind the
caller's back. An unreachable nGen reports "nGen service is off" and
stops; there is no fall-through. Jobs are in-memory server-side: a 404
mid-poll means nGen restarted — resubmit. Client cancellation (MCP
`notifications/cancelled`) and the 15-minute wall clock DELETE the job,
so nGen dequeues or interrupts the GPU render itself. nGen params pass
through verbatim and the engine validates them against the model's own
capabilities profile (`GET /v1/engines/:model/capabilities`): `size`
'WxH' must sit on the model's size grid and `aspect_ratio` on its ratio
set — a 400 names the violated knob; with neither given, the model's own
`default_size` applies (no default size is invented on this path, unlike
the gateway path). `references` become `init_image` (first) +
`reference_images` (rest); nGen requires **PNG data** for `init_image`,
so pass storage paths (converted to data URIs) rather than http URLs.
Model-specific knobs ride in `extra_body`, merged into the job params
verbatim (`negative_prompt`, `steps`, `guidance`, `denoise`, `count`
1–8, … per the capabilities profile).

**Output naming** — base = `YYYYMMDD_HHMM_<slug>` (local server time; slug
from `name` or the first 6 prompt words; `-2`, `-3` … on collision):

```
images/<base>_full.webp    transcode at source resolution (shrink-only cap 10000)
images/<base>_1920.webp    longest-edge downscale, shrink-only
images/<base>_1280.webp
images/<base>_720.webp
images/<base>_180.webp     thumbnail
images/<base>_full.png     lossless PNG original (#58) — for platforms that
                           reject webp (YouTube thumbnails/logos/banners)
images/<base>.json         sidecar: prompt, model, request params, references,
                           lineage, usage/cost, per-file width/height/bytes
```

The PNG original is written in addition to the webp set: when the provider
returns PNG (the normal case) those bytes are written untouched with the
dimensions read from the IHDR chunk; any other source format gets one
nMedia re-encode to PNG under the same shrink-only cap as `full`. In the
sidecar's `files` map it appears under the `png` key alongside the size
keys.

**Vector output** — the branch is chosen *per returned image*, sniffed from
`media_type` and, failing that, the decoded bytes (`<svg` in the first 512
bytes), so a model returning a mixed candidate set gets both treatments. For an
SVG the size-variant set and the PNG original are skipped — a vector rescales
losslessly, and the PNG re-encode would replace the real deliverable with a
raster copy. Instead:

```
images/<base>.svg           provider bytes, written verbatim (the deliverable)
images/<base>_preview.webp  raster ≤1280, shrink-only
images/<base>_thumb.webp    raster ≤180, shrink-only
```

`files.svg` reports the SVG's own intrinsic size (root `width`/`height`,
falling back to `viewBox`) — not the preview raster's capped size. The source is
written **before** any raster call. If preview rendering fails, the valid SVG
and sidecar survive and the result carries a visible warning plus
`preview: { status: "failed", error }` in the sidecar. A truncated SVG (missing
its closing `</svg>`) fails loudly, but the generated bytes and a diagnostic
`validation.error` sidecar are still preserved for inspection.

> **No vector model is configured today.** nGen dropped its vector path
> (verified 2026-11-12: `GET /v1/engines` lists only raster models, so the
> gateway's `coolkid-omnisvg` / `coolkid-starvector` entries were removed). The
> branch is retained because the branch is a property of the *payload*, not of a
> model list: any upstream returning SVG still lands here. Historical
> verification (2026-10-16): `coolkid-omnisvg` returned `media_type:
> image/svg+xml` at a fixed 200×200 viewBox for icons and ignored
> `width`/`height`; `coolkid-starvector` took the input image via
> `input_references` and emitted a viewBox matching the reference.

**Image payloads are bytes or URLs.** Most upstreams inline `b64_json`; MiniMax's
H3 models default to `response_format: "url"` and hand back a CDN link, which the
tool fetches itself (60 s timeout, 64 MB cap) before rendering. A `data:` URI is
accepted on either. MiniMax also reports **per-image failures inside a 200** —
`data[]` slots that carry only `error` (content-safety rejections) — so the tool
skips those slots, keeps the images that did come back, and states how many slots
failed. When every slot fails the call throws with the upstream reason rather
than returning an empty success.

**Returns:** text with model, cost and the per-size file list, plus an MCP
image content block with the 1280px variant (`image/webp`) — the largest
derived size, so the inline preview keeps the detail. The caller
copies whichever sizes it needs out of storage — the tool has no downstream
knowledge.

**Image-to-image:** `references` accepts storage paths (relative to storage
root, read and sent as data URIs) or http(s) URLs (passed through; the
gateway fetches them SSRF-safe). On nGen the references arrive as
`init_image`/`reference_images` and must be **PNG data** — http URLs only
work on gateway models. Editing models — on nGen: `z-image`, `krea2`,
`ideogram4`, `moss-image`, `qwen-image-2.1`, `minimax-h3-image`,
`alphaanything-i2rgba`; on the gateway: `qwen-image`, `minimax-h3-image` —
otherwise the gateway 422s / nGen 400s. Storage
paths in `references` are also recorded in the sidecar's `lineage` array. When
references are present and neither `size` nor `aspect_ratio` was requested, no
default pixel size is invented: the reference image defines the canvas (gateway
path) or the model's default applies (nGen path). An
explicit `size` still passes through verbatim.

**`n` > 1:** each returned image gets its own output set with a `-2`, `-3`
suffix on the slug and its own sidecar.

## Model notes (2026-11-12)

Cloud — `POST` to the provider, billed per image:

| Model id | Notes |
|---|---|
| `krea-2-image` | Krea 2 Medium Turbo via OpenRouter, ~$0.015, fast; i2i broken upstream |
| `krea-2-large-image` | Krea 2 Large, 2K-capable, ~$0.06 |
| `qwen-image` | Qwen Image 3 via OpenRouter, ~$0.03, t2i + i2i |
| `muse-image` | Meta Muse, cheapest (~$0.01); `aspect_ratio` is bucket-collapsed, `size` is honoured |
| `minimax-h3-image` | MiniMax H3 Image, ~$0.022 (1K) — returns a **URL**, not bytes; `size` must be 655,360–20,000,000 px at 1:3–3:1 and a ratio alongside a `WxH` size is a 400; no `negative_prompt`; edits via `/v1/images/edits` are not wired |

Local — nGen on COOLKID (`agents.image.ngen.baseUrl`, today
`http://coolkid:8100`), $0, one job at a time, a *different* model refused
with 503 while another has work queued. Addressed as `coolkid-<service
id>` — the explicit local alias (issue #98: bare ids stay on the gateway,
so bare `minimax-h3-image` is the cloud model, not this one). The live
list is the service's (`GET /v1/models`) — nine models as of 2026-11-29:

| Model id | Notes |
|---|---|
| `z-image` | Z-Image Turbo, ~2 s warm, steps 9 (verified live 2026-11-29) |
| `krea2` | Same checkpoint as the cloud Krea 2 Turbo — prompt parity without cost |
| `ideogram4` | Caption model: JSON layout prompts, best text rendering; no alpha |
| `moss-image` | MOSS-Image, JSON layout prompts, 23.5 GB — one-job model |
| `qwen-image-2.1` | Qwen-Image 2.1, native 2K (32 px grid, max 2752); prose not captions; **only model with real alpha** (needs its RGBA wording); for i2i pass `extra_body: { denoise: 0.45 }` — the engine default 1.0 replaces the latent, so an "edit" without `denoise` is a re-render |
| `minimax-h3-image` | MiniMax H3 Image, 33B, ~21 s warm at 4 MP; no negative prompt, guidance must be 1; editing is reference conditioning — `references[0]` is `<Picture 1>`, more via `extra_body.reference_images` (16 total), `denoise` stays 1. **Bare `minimax-h3-image` is the CLOUD model** (religion's 3840x2160 plates use it); the local checkpoint is `coolkid-minimax-h3-image` |
| `alphaanything-t2rgba` | AlphaAnything text→RGBA element generation |
| `alphaanything-i2rgba` | AlphaAnything image→RGBA: `references[0]` (init_image, PNG) is the element source; the prompt is the element description, wrapped into the extraction instruction automatically — `extra_body.instruction` replaces the wrapping verbatim |
| `ming-image-0.2-design` | Ming-Image 0.2 Design, native 2048²; minutes-scale renders (verified live 2026-11-29) |

## Config

`config.json → agents.image`:

| Key | Default | Meaning |
|---|---|---|
| `folder` | `images` | Storage subfolder for output |
| `sizes` | `[1920, 1280, 720, 180]` | Downscale variants (plus implicit `full`) |
| `quality` | `85` | webp quality for all variants |
| `timeoutMs` | `300000` | Gateway generation timeout (image gen takes 1–2 min) |
| `defaultSize` | `1920x1440` | Gateway-path text-to-image request size when the caller gives neither `size` nor `aspect_ratio`; never injected for reference-based edits, and never injected on the nGen path (each model carries its own `default_size`) |
| `ngen.baseUrl` | — (required) | nGen service URL (`http://coolkid:8100`); missing → agent refuses to init |
| `ngen.jobTimeoutMs` | `900000` | Wall clock per nGen render; on overrun the job is DELETEd (GPU interrupt) |
| `ngen.pollMs` | `1000` | nGen job poll interval |

Gateway HTTP URL + access key come from `config.gateway`; nMedia URL from
top-level `nMediaUrl`; storage root from `agents.storage.root` (missing →
agent refuses to init).

## Dependencies

- **nGen** service API (`/v1/models`, `/v1/jobs`, `/v1/jobs/:id` DELETE,
  `/files/:model/:name`) via the vendored zero-dependency client
  `lib/ngen-client/ngen-client.js` (`NgenClient` + typed errors, vendored
  verbatim from nGen `5a15448`) — local COOLKID renders dispatch here;
  contract: nGen repo `docs/JOB_API_PLAN.md`.
- **Gateway** `POST /v1/images/generations` — returns `b64_json` (PNG).
- **nMedia** `POST /v1/process/image` — base64-in/base64-out, shrink-only
  `max_dimension`, formats jpeg/png/webp/avif/gif. ⚠️ The deployed service
  (`D:\SRV\nMedia`) mounts at `/v1/process`, the older `D:\DEV\MediaService`
  checkout mounts at `/v1/optimize` — they are different codebases.
- **Storage** — files written directly via `fs` into `agents.storage.root`
  (same pattern as forge outputs), not through the storage tool layer.
