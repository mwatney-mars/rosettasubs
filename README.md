# <img src="./public/logo.svg" alt="RosettaSubs Logo" width="36" height="36" align="top" /> RosettaSubs — Stremio Multimodal Subtitles Add-on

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
- **Subtitle Quality QA & Smart Learning**:
  - Release scoring favors matching cut/edition, FPS, streaming service, and `REPACK/PROPER` tags, with an optional `Synced AI (hash sync)` track derived from a `moviehash`-matched source.
  - Per-fetch SRT sanity checks (`empty`, `broken_timestamps`, `truncated`, `wrong_script`, `fps_drift` against cached reference timing) and a post-translation QA gate that skips writing defective outputs to the shared cache.
  - Opt-out-free passive smart learning promotes/demotes subtitles within the same `imdbId:season:episode:lang:videoHash` context once ≥2 distinct users switch away within `2s–15m` (deduplicating Wyzie/Stremio OpenSubtitles mirrors).
- **Subtitle Proxy & Encoding/Format Normalization**:
  - Automatically detects and converts `UTF-16LE/BE`, `Windows-1252` / `Latin1`, and `UTF-8 BOM` to clean `UTF-8`.
  - Converts `.vtt` (WebVTT), `.ass`/`.ssa` (SubStation Alpha), `.sub` (MicroDVD), and `.zip` archives into standard `.srt` on the fly.
- **Two-Tier RAM + Compressed Disk Caching**: Hot in-memory LRU caches backed by sharded `.json.gz` / `.srt.gz` cold disk stores (`7-day` tokenless provider search catalogs with IMDb/`videoHash` deduplication, `30-day` normalized `.srt` files, dual-language merges, and AI translations).
- **User Configuration UI (`/configure`)**: Interactive configuration page that encodes preferences into a stateless URL token (`/:config/manifest.json`).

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
