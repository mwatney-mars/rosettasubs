# <img src="./public/logo.svg" alt="RosettaSubs Logo" width="36" height="36" align="top" /> RosettaSubs — Stremio Subtitles Add-on

> Subtitles in 30+ languages from OpenSubtitles, SubDL, and Wyzie — with dual-language immersion tracks and instant AI translation when subtitles are missing in your language.

A TypeScript + Express Stremio Subtitles Add-on combining **multi-provider aggregation** (**OpenSubtitles v3**, **Wyzie Subs**, **OpenSubtitles REST API v1**, **SubDL**), **Dual-Language Immersion Subtitles**, **Subtitle QA & Smart Learning**, and **AI fallback translation** (**Google Translate built-in**, optional server-side **Google Gemini** / **OpenAI-compatible** keys).

## Features

- **Multi-Provider Parallel Aggregation**: Races OpenSubtitles v3 (`opensubtitles-v3.strem.io`) and Wyzie Subs with a 200ms soft-grace window and background cache upgrades, alongside OpenSubtitles v1 (`moviehash` matching and lazy download resolution) and SubDL.
- **Dual-Language / Immersion Subtitles (`/dual/:token.srt`)**:
  - Timestamp-aligns target-language and native-reference-language tracks by maximum temporal overlap and merges overlapping cues into stacked two-line `.srt` cues (`<b>Target Line</b>` + `<font color="#999999">Native Reference Line</font>`).
  - Automatically falls back to AI translation when either the target or native track is missing.
- **AI Fallback Translation**:
  - Automatically generates on-the-fly AI translation tracks when a configured language is missing from upstream providers (or always, if configured).
  - Preserves exact `.srt` cue timestamps while translating dialogue in concurrent batches.
- **Geo-Default Languages for Unconfigured Installs**:
  - Unconfigured `/subtitles/` requests resolve default languages from `CF-IPCountry` / `x-real-client-country` (e.g., `BR → pob,por,eng`, `PT → por,pob,eng`, `SA/MA/DZ/BH → ara,eng`, `TR → tur,eng`, `GR → ell,eng`, `RO → ron,eng`, `CH → ger,fre,ita,eng`), falling back to `DEFAULT_LANGUAGES` (`eng,spa,fre`) when unknown.
  - Served with `Cache-Control: private, max-age=300` and `Vary: Origin, CF-IPCountry` so CDN edge caches never mix countries; configured URLs (`/:config/subtitles/...`) always keep explicit user languages and shared edge caching.
- **Subtitle Quality QA, Rescue & Smart Learning**:
  - Release scoring favors matching cut/edition, FPS, streaming service, and `REPACK/PROPER` tags, with an optional `Synced AI (hash sync)` track derived from a `moviehash`-matched source.
  - Per-fetch SRT sanity checks (`empty`, `broken_timestamps`, `truncated`, `wrong_script`, `fps_drift` against cached reference timing) run inside `fetchAndNormalizeSubtitle`: hard failures (`empty`, `broken_timestamps`, `wrong_script`) bypass poisoned cache entries, retry fallback mirrors (`fb`, `fbs`, `searchCache`, `osv3`, `subdl`), record `qaRescues` by offending provider/issue, and avoid caching bad output.
  - Post-translation QA gate skips writing defective translations (`empty`, `cue_count_mismatch`, `mostly_untranslated`, `wrong_script`) to the shared translation cache.
  - Passive smart learning (`syncFeedback`) promotes/demotes subtitles within `imdbId:season:episode:lang:videoHash` once ≥2 distinct users switch within `2s–15m`. Picks are recorded **only after** fetch succeeds and `sanity.ok === true`, deduplicating numeric 6–12 digit Wyzie/Stremio OpenSubtitles mirrors.
- **Deterministic Ad & Credit Cleaner (`removeAds`, enabled by default)**:
  - Regex-based cleaner (`src/subtitleCleaner.ts`) strips subtitle site ads, multilingual VIP promos, wrapped URLs, social links, Unicode BiDi-wrapped Arabic/Hebrew credits, and release-team attributions while preserving dialogue lines in mixed cues.
  - Protected by a `>15%` removal safety guard (`>=20` cues). Runs before AI translation and at `/sub` response time without mutating raw cached files; opting out adds `ca: 0` to `/sub` tokens.
- **Subtitle Proxy & Encoding/Format Normalization**:
  - Automatically detects and converts `UTF-16LE/BE`, `Windows-1252` / `Latin1`, and `UTF-8 BOM` to clean `UTF-8`.
  - Converts `.vtt` (WebVTT), `.ass`/`.ssa` (SubStation Alpha), `.sub` (MicroDVD), and `.zip` archives into standard `.srt` on the fly.
- **Two-Tier RAM + Compressed Disk Caching**: Hot in-memory LRU caches backed by sharded `.json.gz` / `.srt.gz` cold disk stores (`7-day` tokenless provider search catalogs with IMDb/`videoHash` deduplication, `30-day` normalized `.srt` files, dual-language merges, and AI translations).
- **User Configuration UI (`/configure`)**:
  - Mobile-responsive page localized across **12 UI languages** (`en`, `es`, `pt`, `fr`, `de`, `it`, `ro`, `tr`, `ru`, `ar`, `id`, `pl`).
  - Starts with no pre-selected subtitle languages for new users (with explicit required-field validation) and collapses optional personal OpenSubtitles/SubDL API keys into an advanced drawer (server-side keys work out of the box).
  - Supports **Stremio** (`stremio://`), **Stremio Web**, **Nuvio** (`nuvio://`), and **Streamlah** / other Stremio-compatible clients via manifest URL.

## Quick Start

```bash
npm install
npm run dev
```

- **Configure UI**: `http://localhost:7000/configure`
- **Default Manifest**: `http://localhost:7000/manifest.json`
- **Health & Cache Stats**: `http://localhost:7000/health`

## Subtitle Search Latency Experiment

The service exposes rolling route/provider P50 and P95 latency samples in the private `/api/stats` dashboard and Prometheus text at `/metrics`. During a controlled search experiment, the Prometheus series `rosettasubs_search_experiment_latency_p95_ms{arm="control"|"budget"}` compares subtitle request latency by stable client cohort.

To enable a temporary 50/50 experiment, set `SUBTITLE_SEARCH_AB_TEST_UNTIL` to a future UTC timestamp before starting/restarting the service. For example, set it five minutes ahead to run a five-minute trial. Optional settings are:

- `SUBTITLE_SEARCH_AB_TEST_BUDGET_MS` — treatment response budget, default `1000` and clamped to 100–3500 ms.
- `SUBTITLE_SEARCH_AB_TEST_BUDGET_PERCENT` — percentage assigned to the budget arm, default `50`.
- `SUBTITLE_SEARCH_AB_TEST_SALT` — optional assignment salt; keep it unchanged for the duration of a trial.

The assignment is stable per client hash. Control and treatment use separate aggregate search-cache keys; provider-specific caches remain shared. Both arms bypass HTTP response caches for the trial so one cohort cannot receive the other cohort's response. Late treatment results complete in the background and refresh the treatment cache. The dashboard and Prometheus metrics include response P50/P95, request counts, empty responses, and returned subtitle totals by arm.

## Observability & Grafana Dashboards

Private stats (`/api/stats` on `:7001`) and Prometheus metrics cover download conversion (`rosettasubs_unique_downloaders*`, `rosettasubs_downloader_conversion_percent`), subtitle/translation QA and fallback rescues (`rosettasubs_subtitle_qa_*`), ad-cleaner stats (`rosettasubs_ad_clean_*`), and smart learning (`rosettasubs_sync_feedback_*`).

Four linked Grafana dashboards live in `grafana/`:

- `grafana/rosettasubs-metrics.json` — **Overview** (`/d/rosettasubs`): executive pulse, quick quality strip, routes, and Loki logs.
- `grafana/rosettasubs-product.json` — **Product & Growth** (`/d/rosettasubs-product`): download conversion, 6h dual-axis downloaders vs search-only zoom, retention, adoption, providers, and languages.
- `grafana/rosettasubs-quality.json` — **Quality & Learning** (`/d/rosettasubs-quality`): SRT/translation QA, rescues by provider/issue, ad cleaner activity, and smart learning signals.
- `grafana/rosettasubs-infra.json` — **Infra, Traffic & AI** (`/d/rosettasubs-infra`): traffic, Render vs Direct migration, latency, access log, AI/translations, Wyzie quota, and cache health.

## Home Server + Cloudflare Tunnel Deployment (Recommended)

Run RosettaSubs on your home server behind a Cloudflare Tunnel (`cloudflared`) with zero port-forwarding:

1. In [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks → Tunnels**, create a tunnel and point your public hostname (e.g., `subs.yourdomain.com`) to `http://rosettasubs:7000`.
2. (Recommended) Add a **Cloudflare Cache Rule** for your hostname:
   - Match: `URI Path` ends with `.json` or `.srt`
   - Cache eligibility: **Eligible for cache** (Use origin `Cache-Control` headers)
3. Copy `.env.example` to `.env`, set `BASE_URL=https://subs.yourdomain.com` and `CLOUDFLARE_TUNNEL_TOKEN=<your_token>`, and start:

```bash
cp .env.example .env
docker compose up --build -d
```
