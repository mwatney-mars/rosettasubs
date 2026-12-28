# <img src="./public/logo.svg" alt="RosettaSubs Logo" width="36" height="36" align="top" /> RosettaSubs — Stremio Subtitles Add-on

> Subtitles in 30+ languages from OpenSubtitles, SubDL, and Wyzie — with automatic ad & credit cleaning, QA fallback checks, smart sync learning, geo-defaults, dual-language immersion, local subtitle archiving, and instant AI translation for Stremio, Nuvio & Streamlah.

A TypeScript + Express Stremio Subtitles Add-on (Node 22) combining **multi-provider aggregation** (**OpenSubtitles v3**, **Wyzie Subs**, **OpenSubtitles REST API v1**, **SubDL**), a **hybrid SQLite + `sha256` local subtitle archive**, **Dual-Language Immersion Subtitles**, **Subtitle QA & Smart Learning**, and **AI fallback translation** (**Google Translate built-in**, optional server-side **Google Gemini** / **OpenAI-compatible** keys).

## Features

- **Multi-Provider Parallel Aggregation**: Races OpenSubtitles v3 (`opensubtitles-v3.strem.io`) and Wyzie Subs with a 200ms soft-grace window and background cache upgrades, alongside OpenSubtitles v1 (`moviehash` matching and lazy download resolution) and SubDL.
- **Hybrid Local Subtitle Archive (`src/subtitleArchive.ts`)**:
  - Lightweight **SQLite (WAL)** metadata index (`imdb_id`, `season_key`, `episode_key`, `lang`, `video_hash`, `provider`, `canonical_url`, `blob_sha256`, `qa_ok`) on SSD (`/mnt/rosettasubs-ssd/data/subtitles-index.db`).
  - Immutable **`sha256`-deduplicated `.srt.gz` blobs** on HDD (`/mnt/rosettasubs-hdd/subtitles/blobs/<aa>/<sha256>.srt.gz`) with atomic temp-file-then-rename writes **before** the SQLite insert and an **`80%` disk usage guardrail** (`SUBTITLE_ARCHIVE_MAX_DISK_RATIO`).
  - Queries local hits first in `<1 ms`: fast-paths directly to `archive://<sha256>` (zero upstream calls or Wyzie credits) on exact `videoHash` matches or when `osv3` is rate-limited and every requested language has `>=2` archived tracks.
  - Only archives subtitles that pass QA (`qa.ok === true`). Legacy 256-shard `.srt.gz` files stay readable and can be indexed incrementally with `scripts/backfill-archive.mjs` (`--dry-run`, `--limit`).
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
  - Repeated upstream `502` responses (`>=2` within `5 min` on the exact URL, post-retry) enter a short-TTL (`15 min`) transient dead-URL cache and skip straight to fallback mirrors without poisoning the permanent `deadUrlCache` or triggering on `429`/`402`. Tracked separately via `rosettasubs_subtitle_dead_url_502_skips_total`.
  - Post-translation QA gate skips writing defective translations (`empty`, `cue_count_mismatch`, `mostly_untranslated`, `wrong_script`) to the shared translation cache, tracks failures by target language (`qualityQa.translate.byLang`), and writes structured `qa` fields to JSONL access logs.
  - Passive smart learning (`syncFeedback`) promotes/demotes subtitles within `imdbId:season:episode:lang:videoHash` once ≥2 distinct users switch within `2s–15m`. Picks are recorded **only after** fetch succeeds and `sanity.ok === true`, deduplicating numeric 6–12 digit Wyzie/Stremio OpenSubtitles mirrors.
- **Deterministic Ad & Credit Cleaner (`removeAds`, enabled by default)**:
  - Regex-based cleaner (`src/subtitleCleaner.ts`) strips subtitle site ads, multilingual VIP promos, wrapped URLs, social links, Unicode BiDi-wrapped Arabic/Hebrew credits, and release-team attributions while preserving dialogue lines in mixed cues.
  - Protected by a `>15%` removal safety guard (`>=20` cues). Runs before AI translation and at `/sub` response time without mutating raw cached files; opting out adds `ca: 0` to `/sub` tokens.
- **Per-IP Rate Limiting (`src/rateLimit.ts`)**:
  - Independent fixed-window limits for `manifest` (`30/min`), `subtitles` (`60/min`), and `/sub/:token` (`30/min`, stops broken player retry loops before hitting `sub_fetch` or `adClean`). Returns `429` with `Retry-After` and `Cache-Control: no-store`.
- **Two-Tier RAM + Split SSD/HDD Disk Caching**:
  - Hot in-memory LRU caches (`SEARCH_CACHE_MAX`, `SUBTITLE_CACHE_MAX`, `CACHE_TTL_MS`) backed by cold disk stores (`SEARCH_COLD_TTL_MS` including persisted `wyzie-raw` search catalogs, and `SUBTITLE_COLD_TTL_MS=0` for indefinite `.srt.gz` retention while skipping the synchronous startup shard scan).
  - Supports separate host mounts via `ROSETTA_DATA_DIR` (SSD: metrics, sync signals, search cache, SQLite index), `ROSETTA_SUBTITLES_DIR` (HDD: `.srt.gz` shards + deduplicated `blobs/`), and `ROSETTA_LOGS_DIR` (HDD: append-only `access-*.jsonl`).
- **Subtitle Proxy & Encoding/Format Normalization**:
  - Automatically detects and converts `UTF-16LE/BE`, `Windows-1252` / `Latin1`, and `UTF-8 BOM` to clean `UTF-8`.
  - Converts `.vtt` (WebVTT), `.ass`/`.ssa` (SubStation Alpha), `.sub` (MicroDVD), and `.zip` archives into standard `.srt` on the fly.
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

## Zero-Downtime Blue/Green Deployment

Production runs two internal app slots (`rosettasubs-blue`, `rosettasubs-green`) behind `rosettasubs-proxy` (`nginx:alpine` on `:7000` and `:7001`, blocking `/internal/` externally).

```bash
cd /opt/rosettasubs
git pull --ff-only
./scripts/deploy.sh
```

How `scripts/deploy.sh` swaps safely without overwriting shared disk state:
1. Builds the idle slot image and boots it in standby (reads `data/.active-slot` via `src/handoff.ts` so disk writes stay paused).
2. Waits until `/health` returns `200`.
3. Calls `POST /internal/prepare-handoff` on the active slot (flushes + pauses metrics, sync signals, caches, and runs SQLite `wal_checkpoint(TRUNCATE)` + close).
4. Calls `POST /internal/promote` on the new slot (reloads fresh `metrics.json` & `sync-signals.json`, updates `.active-slot`, reopens SQLite, resumes writes).
5. Atomically swaps `deploy/nginx/upstream.conf` and runs `nginx -s reload` (0ms cutover gap), drains the old slot for 6s, and stops it cleanly.

> Set a persistent `ACCESS_LOG_SALT` in `.env` so anonymous `anonId` values in `access-*.jsonl` stay stable across deploys.

### Backfilling Legacy Shards into the SQLite Archive

```bash
docker cp scripts/backfill-archive.mjs rosettasubs-blue:/app/backfill-archive.mjs
docker exec rosettasubs-blue node /app/backfill-archive.mjs --dry-run --limit 5000
docker exec -d rosettasubs-blue sh -c "nice -n 19 node /app/backfill-archive.mjs > /tmp/backfill.log 2>&1"
```

The script is idempotent (`ON CONFLICT DO NOTHING`), deduplicates blobs by `sha256`, commits in batches of `200` (WAL mode), and stops at `SUBTITLE_ARCHIVE_MAX_DISK_RATIO`.

## Subtitle Search Latency Experiment

The service exposes rolling route/provider P50 and P95 latency samples in the private `/api/stats` dashboard and Prometheus text at `/metrics`. During a controlled search experiment, the Prometheus series `rosettasubs_search_experiment_latency_p95_ms{arm="control"|"budget"}` compares subtitle request latency by stable client cohort.

To enable a temporary 50/50 experiment, set `SUBTITLE_SEARCH_AB_TEST_UNTIL` to a future UTC timestamp before starting/restarting the service. Optional settings:

- `SUBTITLE_SEARCH_AB_TEST_BUDGET_MS` — treatment response budget, default `1000` (clamped 100–3500 ms).
- `SUBTITLE_SEARCH_AB_TEST_BUDGET_PERCENT` — percentage assigned to the budget arm, default `50`.
- `SUBTITLE_SEARCH_AB_TEST_SALT` — optional assignment salt; keep unchanged for the duration of a trial.

## Observability & Grafana Dashboards

Private stats (`/api/stats` on `:7001`) and Prometheus metrics (scraped via `rosettasubs-exporter`) cover download conversion, subtitle/translation QA (`rosettasubs_subtitle_qa_*`, `rosettasubs_translate_qa_by_lang_total`), repeated-`502` skips (`rosettasubs_subtitle_dead_url_502_skips_*`), ad cleaner stats (`rosettasubs_ad_clean_*`), smart learning (`rosettasubs_sync_feedback_*`), and local SQLite archive usage (`rosettasubs_subtitle_archive_*`).

Four linked Grafana dashboards live in `grafana/`:

- `grafana/rosettasubs-metrics.json` — **Overview** (`/d/rosettasubs`): executive pulse, quick quality strip, routes, and Loki logs.
- `grafana/rosettasubs-product.json` — **Product & Growth** (`/d/rosettasubs-product`): download conversion, single-axis `Downloads / Search % (Flow)` (1h rolling vs 6h baseline), retention, adoption, providers, and languages.
- `grafana/rosettasubs-quality.json` — **Quality & Learning** (`/d/rosettasubs-quality`): SRT/translation QA, rescues by provider/issue, ad cleaner activity, smart learning signals, translate QA fail rate by language, and repeated-502 skips.
- `grafana/rosettasubs-infra.json` — **Infra, Traffic & AI** (`/d/rosettasubs-infra`): traffic, Render vs Direct migration, latency, access log, AI/translations, Wyzie quota, cache health, and local SQLite archive growth/hits.

## Home Server + Cloudflare Tunnel Deployment

Run RosettaSubs on your home server behind a Cloudflare Tunnel (`cloudflared`) with zero port-forwarding:

1. In [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks → Tunnels**, create a tunnel and point your public hostname (e.g., `subs.yourdomain.com`) to `http://rosettasubs-proxy:7000`.
2. (Recommended) Add a **Cloudflare Cache Rule** for your hostname:
   - Match: `URI Path` ends with `.json` or `.srt`
   - Cache eligibility: **Eligible for cache** (Use origin `Cache-Control` headers)
3. Copy `.env.example` to `.env`, configure `BASE_URL`, `ROSETTA_DATA_DIR`, `ROSETTA_SUBTITLES_DIR`, `ROSETTA_LOGS_DIR`, `ACCESS_LOG_SALT`, and `CLOUDFLARE_TUNNEL_TOKEN`, then deploy with `./scripts/deploy.sh`.
