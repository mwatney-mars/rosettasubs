export function renderDashboardPage(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="icon" type="image/svg+xml" href="/logo.svg" />
  <title>RosettaSubs — Observability</title>
  <style>
    :root {
      --bg-deep: #0c0c0d;
      --bg: #121214;
      --card: #18181b;
      --raised: #222226;
      --bar-neutral: #2b2b30;
      --bar-current: #585862;
      --hairline: rgba(255, 255, 255, 0.08);
      --hairline-strong: rgba(255, 255, 255, 0.14);
      --text: #ededef;
      --text-secondary: #a8a8b0;
      --muted: #7f7f88;
      --accent: #e5a93c;
      --positive: #4cc38a;
      --negative: #e5484d;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --radius: 12px;
      --gap: 14px;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      overflow-x: hidden;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 13px;
      line-height: 20px;
      -webkit-font-smoothing: antialiased;
    }

    .container {
      width: 100%;
      max-width: 1480px;
      margin: 0 auto;
      padding: 0 clamp(12px, 2.5vw, 28px) 48px;
    }

    /* Sticky Topbar + Domain Tabs */
    header.topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(18, 18, 20, 0.92);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--hairline);
      margin: 0 calc(clamp(12px, 2.5vw, 28px) * -1) 18px;
      padding: 12px clamp(12px, 2.5vw, 28px) 0;
    }

    .topbar-main {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px 16px;
      padding-bottom: 10px;
    }

    .title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .title-row img {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      flex-shrink: 0;
    }

    h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--positive);
      box-shadow: 0 0 0 3px rgba(76, 195, 138, 0.14);
      flex-shrink: 0;
    }

    .status-dot.warn {
      background: var(--accent);
      box-shadow: 0 0 0 3px rgba(229, 169, 60, 0.16);
    }

    .status-dot.err {
      background: var(--negative);
      box-shadow: 0 0 0 3px rgba(229, 72, 77, 0.18);
    }

    .topbar-right {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 14px;
    }

    .meta {
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      line-height: 16px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: var(--raised);
      color: var(--text-secondary);
      border: 1px solid var(--hairline);
    }

    .badge.ok { color: var(--positive); border-color: rgba(76, 195, 138, 0.25); background: rgba(76, 195, 138, 0.08); }
    .badge.warn { color: var(--accent); border-color: rgba(229, 169, 60, 0.28); background: rgba(229, 169, 60, 0.08); }
    .badge.err { color: var(--negative); border-color: rgba(229, 72, 77, 0.3); background: rgba(229, 72, 77, 0.09); }

    nav.tabs {
      display: flex;
      align-items: center;
      gap: 4px;
      overflow-x: auto;
      scrollbar-width: none;
    }

    nav.tabs::-webkit-scrollbar { display: none; }

    .tab-btn {
      position: relative;
      appearance: none;
      background: transparent;
      border: 0;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      padding: 8px 12px 10px;
      cursor: pointer;
      white-space: nowrap;
      transition: color 140ms var(--ease);
    }

    .tab-btn:hover { color: var(--text); }

    .tab-btn.active { color: var(--text); }

    .tab-btn.active::after {
      content: "";
      position: absolute;
      left: 10px;
      right: 10px;
      bottom: 0;
      height: 2px;
      border-radius: 2px 2px 0 0;
      background: var(--accent);
    }

    .tab-count {
      margin-left: 6px;
      padding: 1px 5px;
      border-radius: 999px;
      font-size: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: rgba(229, 72, 77, 0.16);
      color: var(--negative);
    }

    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    /* Grids */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: var(--gap);
      margin-bottom: var(--gap);
    }

    .kpi-grid.cols-4 {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }

    .grid-main {
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(420px, 1fr);
      gap: var(--gap);
      margin-bottom: var(--gap);
      align-items: stretch;
    }

    .grid-3 {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: var(--gap);
      margin-bottom: var(--gap);
    }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--gap);
      margin-bottom: var(--gap);
    }

    @media (max-width: 1180px) {
      .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .grid-main { grid-template-columns: minmax(0, 1fr); }
      .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 820px) {
      .kpi-grid, .kpi-grid.cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .grid-2, .grid-3 { grid-template-columns: minmax(0, 1fr); }
    }

    /* Cards */
    .card {
      background: var(--card);
      border: 1px solid var(--hairline);
      border-radius: var(--radius);
      padding: 16px 18px;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }

    .card.kpi {
      padding: 14px 16px;
      justify-content: space-between;
    }

    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 10px;
      margin-bottom: 12px;
    }

    .card-title {
      margin: 0;
      font-size: 13px;
      line-height: 18px;
      font-weight: 600;
      color: var(--text);
      letter-spacing: -0.005em;
    }

    .kpi-label {
      font-size: 12px;
      line-height: 16px;
      color: var(--text-secondary);
    }

    .kpi-value {
      font-size: clamp(20px, 2vw, 26px);
      line-height: 1.2;
      font-weight: 600;
      margin: 6px 0 8px;
      letter-spacing: -0.02em;
      font-variant-numeric: tabular-nums;
    }

    .kpi-sub {
      font-size: 11px;
      line-height: 16px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }

    .kpi-sub strong { color: var(--text-secondary); font-weight: 500; }

    /* Bar Chart */
    .bars {
      display: flex;
      align-items: flex-end;
      gap: clamp(2px, 0.35vw, 4px);
      flex: 1 1 auto;
      min-height: 200px;
      padding-top: 14px;
      border-bottom: 1px solid var(--hairline);
      background-image: linear-gradient(to bottom, var(--hairline) 1px, transparent 1px);
      background-size: 100% 25%;
    }

    .bar-col {
      flex: 1 1 0;
      min-width: 2px;
      background: var(--bar-neutral);
      border-radius: 2px 2px 0 0;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: flex-start;
      transition: opacity 120ms var(--ease);
    }

    .bar-col.current { background: var(--bar-current); }
    .bar-col:hover { opacity: 0.78; }
    .bar-seg-error { width: 100%; background: var(--negative); min-height: 2px; flex-shrink: 0; }
    .bar-seg-render { width: 100%; background: var(--accent); min-height: 2px; flex-shrink: 0; }

    .chart-legend {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 11px;
      color: var(--text-secondary);
    }

    .legend-item { display: inline-flex; align-items: center; gap: 5px; }
    .legend-swatch { width: 8px; height: 8px; border-radius: 2px; }

    .chart-axis {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
      margin-top: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }

    /* Tables & Key-Value Rows */
    .table-wrap {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }

    .table-scroll {
      max-height: 440px;
      overflow-y: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
      line-height: 18px;
      font-variant-numeric: tabular-nums;
    }

    thead th {
      position: sticky;
      top: 0;
      background: var(--card);
      z-index: 1;
      text-align: left;
      height: 32px;
      padding: 0 8px;
      color: var(--muted);
      font-weight: 500;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      border-bottom: 1px solid var(--hairline-strong);
      white-space: nowrap;
    }

    tbody td {
      height: 34px;
      padding: 0 8px;
      border-bottom: 1px solid var(--hairline);
      white-space: nowrap;
      color: var(--text-secondary);
    }

    tbody tr:last-child td { border-bottom: 0; }
    tbody tr:hover td { background: rgba(255, 255, 255, 0.02); }

    th:first-child, td:first-child { padding-left: 0; }
    th:last-child, td:last-child { padding-right: 0; }

    th.num, td.num {
      text-align: right;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--text);
    }

    th.path-col, td.path-cell {
      width: 100%;
      max-width: 0;
      min-width: 200px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .kv-list {
      display: flex;
      flex-direction: column;
    }

    .kv-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      min-height: 32px;
      padding: 4px 0;
      border-bottom: 1px solid var(--hairline);
      color: var(--text-secondary);
    }

    .kv-row:last-child { border-bottom: 0; }

    .kv-val {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--text);
      font-variant-numeric: tabular-nums;
      text-align: right;
      white-space: nowrap;
    }

    .media-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: 6px 18px;
    }

    .bar-inline {
      display: inline-block;
      height: 5px;
      border-radius: 999px;
      background: rgba(229, 169, 60, 0.65);
      margin-left: 8px;
      vertical-align: middle;
    }

    .status-ok { color: var(--positive); }
    .status-warn { color: var(--accent); }
    .status-err { color: var(--negative); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-variant-numeric: tabular-nums; }

    a { color: var(--text-secondary); text-decoration: none; }
    a:hover { color: var(--text); text-decoration: underline; }

    .filter-pills {
      display: inline-flex;
      gap: 2px;
      background: var(--bg-deep);
      padding: 2px;
      border-radius: 6px;
      border: 1px solid var(--hairline);
    }

    .filter-btn {
      background: transparent;
      border: 0;
      color: var(--muted);
      font-family: inherit;
      font-size: 11px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 4px;
      cursor: pointer;
    }

    .filter-btn.active { background: var(--raised); color: var(--text); }

    .empty-state {
      color: var(--muted);
      font-size: 12px;
      padding: 12px 0;
    }

    @media (max-width: 640px) {
      .hide-sm { display: none; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="topbar-main">
        <div class="title-row">
          <img src="/logo.svg" alt="RosettaSubs" />
          <h1>RosettaSubs Observability</h1>
          <span class="badge">v1.3.0</span>
          <span id="healthDot" class="status-dot" title="LAN private telemetry active"></span>
        </div>
        <div class="topbar-right">
          <span id="uptimeText" class="meta">Loading...</span>
          <span id="refreshIndicator" class="meta">3s interval</span>
        </div>
      </div>
      <nav class="tabs" role="tablist" aria-label="Dashboard sections">
        <button type="button" class="tab-btn active" data-tab="overview" role="tab" aria-selected="true">Overview</button>
        <button type="button" class="tab-btn" data-tab="product" role="tab" aria-selected="false">Product</button>
        <button type="button" class="tab-btn" data-tab="content" role="tab" aria-selected="false">Content &amp; AI</button>
        <button type="button" class="tab-btn" data-tab="ops" role="tab" aria-selected="false">Ops &amp; Logs<span id="opsErrBadge" class="tab-count" style="display:none">0</span></button>
      </nav>
    </header>

    <!-- TAB 1: OVERVIEW -->
    <section id="tab-overview" class="tab-panel active" role="tabpanel">
      <div class="kpi-grid">
        <div class="card kpi">
          <div class="kpi-label">Active users (24h)</div>
          <div id="kpiUsers24h" class="kpi-value">0</div>
          <div class="kpi-sub">5m <strong id="kpiUsers5m">0</strong> · 1h <strong id="kpiUsers1h">0</strong> · All <strong id="kpiUsersTotal">0</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Requests</div>
          <div id="kpiReqTotal" class="kpi-value">0</div>
          <div class="kpi-sub"><strong id="kpiReqMin">0</strong>/min · 60m <strong id="kpiReq60m">0</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Latency &amp; egress</div>
          <div id="kpiP95Ms" class="kpi-value">0 ms</div>
          <div class="kpi-sub">p95 · avg <strong id="kpiAvgMs">0 ms</strong> · out <strong id="kpiTrafficOut">0 B</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Cache hit rate</div>
          <div id="kpiCacheHit" class="kpi-value">0%</div>
          <div class="kpi-sub">search <strong id="kpiSearchCache">0</strong> · disk <strong id="kpiSubCache">0</strong> · <strong id="kpiRam">0 MB</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Downloader conv. (7d)</div>
          <div id="kpiConv7d" class="kpi-value">0%</div>
          <div class="kpi-sub">dl <strong id="kpiDl7d">0</strong> · render <strong id="kpiRenderReqs">0</strong></div>
        </div>
      </div>

      <div class="grid-main">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Requests per minute (60m)</h2>
            <div class="chart-legend">
              <span class="legend-item"><span class="legend-swatch" style="background: var(--bar-current)"></span>Direct</span>
              <span class="legend-item"><span class="legend-swatch" style="background: var(--accent)"></span>Render</span>
              <span class="legend-item"><span class="legend-swatch" style="background: var(--negative)"></span>Errors</span>
              <span id="statusSummary" class="meta"></span>
            </div>
          </div>
          <div id="barsContainer" class="bars"></div>
          <div class="chart-axis">
            <span id="axisStart">-59m</span>
            <span>-30m</span>
            <span id="axisEnd">Now</span>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Traffic by route</h2>
            <span id="kpiTrafficIn" class="meta">in 0 B</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Endpoint</th>
                  <th class="num">Reqs</th>
                  <th class="num">Egress</th>
                  <th class="num hide-sm">Avg</th>
                  <th class="num hide-sm">P95</th>
                  <th class="num">Err 1h (All)</th>
                </tr>
              </thead>
              <tbody id="routeTableBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="grid-3">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Upstream providers</h2>
            <span class="meta">avg / p95 / err</span>
          </div>
          <div id="overviewProviders" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Top countries (cumulative)</h2>
            <span class="meta">1h/24h in /metrics</span>
          </div>
          <div id="countryPills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Structured access log</h2>
            <span id="overviewLogBadge" class="badge">off</span>
          </div>
          <div id="overviewAccessLog" class="kv-list"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Recent requests</h2>
          <div class="filter-pills">
            <button type="button" id="filterAllBtn" class="filter-btn active">All</button>
            <button type="button" id="filterErrBtn" class="filter-btn">Errors only</button>
          </div>
        </div>
        <div class="table-scroll table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Route</th>
                <th class="path-col">Path</th>
                <th class="num">Status</th>
                <th class="num hide-sm">Latency</th>
                <th class="num hide-sm">Size</th>
                <th>Client</th>
              </tr>
            </thead>
            <tbody id="eventsBody"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- TAB 2: PRODUCT -->
    <section id="tab-product" class="tab-panel" role="tabpanel">
      <div class="kpi-grid cols-4">
        <div class="card kpi">
          <div class="kpi-label">Real downloaders (24h / 7d)</div>
          <div id="kpiProdDl24h" class="kpi-value">0</div>
          <div class="kpi-sub">7d <strong id="kpiProdDl7d">0</strong> · search-only <strong id="kpiProdSearchOnly">0</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Fetch / search ratio</div>
          <div id="kpiProdFetchRatio" class="kpi-value">0%</div>
          <div class="kpi-sub">searches <strong id="kpiProdSearches">0</strong> · sub <strong id="kpiProdSubFetch">0</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Retention D1 / D7 / D30</div>
          <div id="kpiProdRetD1" class="kpi-value">0%</div>
          <div class="kpi-sub">D7 <strong id="kpiProdRetD7">0%</strong> · D30 <strong id="kpiProdRetD30">0%</strong></div>
        </div>
        <div class="card kpi">
          <div class="kpi-label">Star clicks</div>
          <div id="kpiProdStars" class="kpi-value">0</div>
          <div class="kpi-sub">unique <strong id="kpiProdStarUsers">0</strong> · cfg <strong id="kpiProdCfgViews">0</strong> · inst <strong id="kpiProdInstallClicks">0</strong> · render <strong id="kpiRenderSaved">0 B</strong></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Playback vs search funnel</h2>
            <span id="playbackSummary" class="meta">0%</span>
          </div>
          <div id="playbackPills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Feature adoption (7d / all)</h2>
            <span id="featureSummary" class="meta">0 cfg</span>
          </div>
          <div id="featurePills" class="kv-list"></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Retention cohorts &amp; request quantiles</h2>
            <span class="meta">rolling UTC</span>
          </div>
          <div id="retentionPills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Star click sources</h2>
            <span id="starSummary" class="meta">0 total</span>
          </div>
          <div id="starPills" class="kv-list"></div>
        </div>
      </div>
    </section>

    <!-- TAB 3: CONTENT & AI -->
    <section id="tab-content" class="tab-panel" role="tabpanel">
      <div class="card" style="margin-bottom: var(--gap);">
        <div class="card-head">
          <h2 class="card-title">Languages — searched, served &amp; coverage</h2>
          <span class="meta">empty % = provider returned 0</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Language</th>
                <th class="num">Searched</th>
                <th class="num">Served</th>
                <th class="num">Provider Empty</th>
                <th class="num">AI Offered</th>
              </tr>
            </thead>
            <tbody id="languagesTableBody"></tbody>
          </table>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">AI usage &amp; tokens</h2>
            <span class="meta">user / prewarm</span>
          </div>
          <div id="aiUsagePills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Translation engines &amp; cache</h2>
            <span class="meta">count / avg / err</span>
          </div>
          <div id="translationPills" class="kv-list"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Most requested titles</h2>
          <span class="meta">IMDb</span>
        </div>
        <div id="mediaPills" class="media-grid"></div>
      </div>
    </section>

    <!-- TAB 4: OPS & LOGS -->
    <section id="tab-ops" class="tab-panel" role="tabpanel">
      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Upstream providers &amp; error reasons</h2>
            <span class="meta">live rolling p95</span>
          </div>
          <div id="opsProviderPills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Wyzie Pro quota</h2>
            <span id="wyzieStatusBadge" class="badge">off</span>
          </div>
          <div id="wyzieQuotaPills" class="kv-list"></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">Subtitle search A/B experiment</h2>
            <span class="meta">control vs budget</span>
          </div>
          <div id="searchExperimentPills" class="kv-list"></div>
        </div>
        <div class="card">
          <div class="card-head">
            <h2 class="card-title">JSONL access log pipeline</h2>
            <span id="opsLogBadge" class="badge">off</span>
          </div>
          <div id="opsAccessLog" class="kv-list"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Recent errors (last 60)</h2>
          <span class="meta">4xx / 5xx</span>
        </div>
        <div class="table-scroll table-wrap">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Route</th>
                <th class="path-col">Path</th>
                <th class="num">Status</th>
                <th class="num hide-sm">Latency</th>
                <th>Client</th>
              </tr>
            </thead>
            <tbody id="opsErrorsBody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </div>

  <script>
    const ROUTE_NAMES = {
      subtitles: 'Subtitles (/subtitles)',
      subProxy: 'SRT proxy (/sub)',
      dual: 'Dual track (/dual)',
      translate: 'AI translate (/translate)',
      configure: 'Configure (/configure)',
      manifest: 'Manifest (/manifest)',
      starClick: 'Star click (/go/star)',
      installClick: 'Install click (/go/install)',
      transcribe: 'Transcribe (legacy)',
      other: 'Other'
    };

    const TRANSLATION_LABELS = {
      cacheHit: 'Cache hit (translate)',
      dualCacheHit: 'Cache hit (dual)',
      freeBuiltIn: 'Built-in (Google)',
      geminiByok: 'Gemini BYOK (legacy)',
      openaiByok: 'OpenAI BYOK (legacy)',
      quotaFallback: 'Cooldown fallback'
    };

    const AI_TASK_LABELS = {
      translate: 'Translate (LLM)',
      annotate: 'Idiom annotate (legacy)',
      transcribe: 'Audio transcribe (legacy)'
    };

    const PROVIDER_LABELS = {
      osv3: 'OpenSubtitles v3',
      wyzie: 'Wyzie API',
      opensubtitles: 'OpenSubtitles REST',
      subdl: 'SubDL API'
    };

    const STAR_LABELS = {
      pre: 'Pre-install CTA',
      post: 'Post-install CTA',
      returning: 'Returning user CTA',
      topbar: 'Topbar badge',
      github: 'GitHub repo'
    };

    function escapeHtml(s) {
      return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtBytes(b) {
      if (!b || b < 1024) return (b || 0) + ' B';
      if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
      if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
      return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }

    function fmtUptime(s) {
      const d = Math.floor(s / 86400);
      const h = Math.floor((s % 86400) / 3600);
      const m = Math.floor((s % 3600) / 60);
      return (d > 0 ? d + 'd ' : '') + h + 'h ' + m + 'm';
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function fmtLocalTime(isoOrMs) {
      const dt = new Date(isoOrMs);
      if (Number.isNaN(dt.getTime())) return String(isoOrMs).slice(11, 19);
      return pad2(dt.getHours()) + ':' + pad2(dt.getMinutes()) + ':' + pad2(dt.getSeconds());
    }

    function fmtLocalHM(isoOrMs) {
      const dt = new Date(isoOrMs);
      if (Number.isNaN(dt.getTime())) return String(isoOrMs);
      return pad2(dt.getHours()) + ':' + pad2(dt.getMinutes());
    }

    function fmtLocalDateTime(isoOrMs) {
      const dt = new Date(isoOrMs);
      if (Number.isNaN(dt.getTime())) return String(isoOrMs).slice(0, 19).replace('T', ' ');
      return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate()) + ' ' + fmtLocalTime(dt);
    }

    function kvRows(rows) {
      return rows.map(([k, v]) => '<div class="kv-row"><span>' + k + '</span><span class="kv-val">' + v + '</span></div>').join('');
    }

    // Tab navigation with hash persistence
    const VALID_TABS = new Set(['overview', 'product', 'content', 'ops']);
    function activateTab(name) {
      const target = VALID_TABS.has(name) ? name : 'overview';
      document.querySelectorAll('.tab-btn').forEach((btn) => {
        const active = btn.dataset.tab === target;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      document.querySelectorAll('.tab-panel').forEach((panel) => {
        panel.classList.toggle('active', panel.id === 'tab-' + target);
      });
      if (window.location.hash !== '#' + target) {
        history.replaceState(null, '', '#' + target);
      }
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => activateTab(btn.dataset.tab));
    });
    const initialTab = window.location.hash.replace(/^#/, '');
    if (VALID_TABS.has(initialTab)) activateTab(initialTab);

    let showErrorsOnly = false;
    let lastSnapshot = null;

    document.getElementById('filterAllBtn').addEventListener('click', () => {
      showErrorsOnly = false;
      document.getElementById('filterAllBtn').classList.add('active');
      document.getElementById('filterErrBtn').classList.remove('active');
      if (lastSnapshot) renderEventsTable(lastSnapshot);
    });

    document.getElementById('filterErrBtn').addEventListener('click', () => {
      showErrorsOnly = true;
      document.getElementById('filterErrBtn').classList.add('active');
      document.getElementById('filterAllBtn').classList.remove('active');
      if (lastSnapshot) renderEventsTable(lastSnapshot);
    });

    function buildEventRows(list, includeSize) {
      if (!list.length) {
        const span = includeSize ? 7 : 6;
        return '<tr><td colspan="' + span + '" class="empty-state">No records</td></tr>';
      }
      return list.map((ev) => {
        const stClass = ev.status >= 500 ? 'status-err' : ev.status >= 400 ? 'status-warn' : 'status-ok';
        const tags = (ev.viaRender ? ' · <span class="status-warn">render</span>' : '') +
          (ev.searchExperiment ? ' · <span class="meta">' + escapeHtml(ev.searchExperiment) + '</span>' : '');
        const safePath = escapeHtml(ev.path);
        const sizeCol = includeSize ? '<td class="num hide-sm">' + fmtBytes(ev.bytesSent) + '</td>' : '';
        return '<tr>' +
          '<td class="mono">' + fmtLocalTime(ev.ts) + '</td>' +
          '<td>' + escapeHtml(ev.route) + tags + '</td>' +
          '<td class="mono path-cell" title="' + safePath + '">' + safePath + '</td>' +
          '<td class="num ' + stClass + '">' + ev.status + '</td>' +
          '<td class="num hide-sm">' + ev.durationMs + ' ms</td>' +
          sizeCol +
          '<td class="mono">' + escapeHtml(ev.country) + ' · ' + escapeHtml((ev.clientHash || '').slice(0, 8)) + '</td>' +
          '</tr>';
      }).join('');
    }

    function renderEventsTable(d) {
      const list = showErrorsOnly ? (d.recentErrors || []) : (d.recentEvents || []);
      document.getElementById('eventsBody').innerHTML = buildEventRows(list, true);
      document.getElementById('opsErrorsBody').innerHTML = buildEventRows(d.recentErrors || [], false);
    }

    function renderProviderList(d, includeReasons) {
      if (!d.providers) return '<div class="empty-state">No provider data yet</div>';
      const rows = Object.entries(PROVIDER_LABELS)
        .filter(([k]) => k !== 'wyzie' || (d.wyzieQuota && d.wyzieQuota.configured) || (d.providers.wyzie && d.providers.wyzie.requests > 0))
        .map(([k, label]) => {
          const st = d.providers[k] || { requests: 0, errors: 0, resultsReturned: 0, totalMs: 0 };
          const avg = st.requests > 0 ? Math.round(st.totalMs / st.requests) + ' ms' : '-';
          const pl = (d.latencyDistributions && d.latencyDistributions.providers[k]) || {};
          const p95 = pl.sampleCount > 0 ? pl.p95Ms + ' ms' : '-';
          const errPart = st.errors > 0 ? ' · <span class="status-err">' + st.errors + ' err</span>' : '';
          let sub = '';
          if (includeReasons && st.errorReasons) {
            const reasons = Object.entries(st.errorReasons)
              .sort((a, b) => b[1] - a[1])
              .map(([r, c]) => escapeHtml(r) + '=' + c)
              .join(', ');
            if (reasons) sub = ' <span class="meta">[' + reasons + ']</span>';
          }
          return [label + sub, st.requests.toLocaleString() + ' <span class="meta">(' + avg + ' / ' + p95 + errPart + ')</span>'];
        });
      return kvRows(rows);
    }

    function renderAccessLogCard(al, badgeId, containerId) {
      const badge = document.getElementById(badgeId);
      const box = document.getElementById(containerId);
      if (!al) {
        badge.textContent = 'n/a';
        badge.className = 'badge';
        box.innerHTML = '<div class="empty-state">Access log stats unavailable</div>';
        return;
      }
      const hasIssues = al.droppedRecords > 0 || al.writeErrors > 0;
      badge.textContent = !al.enabled ? 'disabled' : hasIssues ? 'degraded' : 'active';
      badge.className = 'badge ' + (!al.enabled ? '' : hasIssues ? 'warn' : 'ok');
      box.innerHTML = kvRows([
        ['Written records', (al.writtenRecords || 0).toLocaleString()],
        ['Dropped records', al.droppedRecords > 0 ? '<span class="status-err">' + al.droppedRecords.toLocaleString() + '</span>' : '0'],
        ['Write errors', al.writeErrors > 0 ? '<span class="status-err">' + al.writeErrors.toLocaleString() + '</span>' : '0'],
        ['Buffered in RAM', (al.bufferedRecords || 0).toLocaleString()]
      ]);
    }

    function renderLanguagesTable(d) {
      const map = new Map();
      (d.topLanguages || []).forEach((x) => {
        const key = String(x.lang || '').toLowerCase();
        if (!key) return;
        const row = map.get(key) || { lang: key, searched: 0, served: 0, providerEmpty: 0, queries: 0, aiOffered: 0 };
        row.searched = x.count || 0;
        map.set(key, row);
      });
      (d.playedLanguages || []).forEach((x) => {
        const key = String(x.lang || '').toLowerCase();
        if (!key) return;
        const row = map.get(key) || { lang: key, searched: 0, served: 0, providerEmpty: 0, queries: 0, aiOffered: 0 };
        row.served = x.count || 0;
        map.set(key, row);
      });
      (d.languageCoverage || []).forEach((x) => {
        const key = String(x.lang || '').toLowerCase();
        if (!key) return;
        const row = map.get(key) || { lang: key, searched: 0, served: 0, providerEmpty: 0, queries: 0, aiOffered: 0 };
        row.queries = x.queries || 0;
        row.providerEmpty = x.providerEmpty || 0;
        row.aiOffered = x.aiOffered || 0;
        map.set(key, row);
      });

      const rows = Array.from(map.values())
        .sort((a, b) => (b.searched + b.served) - (a.searched + a.served))
        .slice(0, 20);

      const tbody = document.getElementById('languagesTableBody');
      if (!rows.length) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No language data yet</td></tr>';
        return;
      }
      tbody.innerHTML = rows.map((r) => {
        const emptyPct = r.queries > 0 ? Math.round((r.providerEmpty / r.queries) * 1000) / 10 : null;
        const emptyCls = emptyPct === null ? 'meta' : emptyPct >= 50 ? 'status-err' : emptyPct >= 20 ? 'status-warn' : 'status-ok';
        const emptyCell = emptyPct === null
          ? '<span class="meta">-</span>'
          : '<span class="' + emptyCls + '">' + emptyPct + '%</span> <span class="meta">(' + r.providerEmpty + '/' + r.queries + ')</span>';
        return '<tr>' +
          '<td class="mono">' + escapeHtml(r.lang.toUpperCase()) + '</td>' +
          '<td class="num">' + r.searched.toLocaleString() + '</td>' +
          '<td class="num">' + r.served.toLocaleString() + '</td>' +
          '<td class="num">' + emptyCell + '</td>' +
          '<td class="num">' + r.aiOffered.toLocaleString() + '</td>' +
          '</tr>';
      }).join('');
    }

    async function refresh() {
      const ind = document.getElementById('refreshIndicator');
      try {
        const sep = window.location.search ? '&' : '?';
        const res = await fetch('/api/stats' + (window.location.search || '') + sep + '_t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) {
          ind.textContent = 'HTTP ' + res.status + ' · retrying';
          return;
        }
        const d = await res.json();
        ind.textContent = 'Updated ' + fmtLocalTime(d.now) + ' · 3s';
        document.getElementById('uptimeText').textContent =
          'Uptime ' + fmtUptime(d.uptimeSeconds) + ' · Since ' + fmtLocalDateTime(d.startedAt);

        // Overview KPIs
        document.getElementById('kpiUsers24h').textContent = d.users.active24h.toLocaleString();
        document.getElementById('kpiUsers5m').textContent = d.users.active5m.toLocaleString();
        document.getElementById('kpiUsers1h').textContent = d.users.active1h.toLocaleString();
        document.getElementById('kpiUsersTotal').textContent = (d.users.lifetimeUnique ?? d.users.totalUnique).toLocaleString();

        document.getElementById('kpiReqTotal').textContent = d.traffic.totalRequests.toLocaleString();
        document.getElementById('kpiReqMin').textContent = d.traffic.requestsLastMinute.toLocaleString();
        document.getElementById('kpiReq60m').textContent = d.traffic.requestsLast60m.toLocaleString();

        document.getElementById('kpiP95Ms').textContent = d.traffic.p95LatencyMs + ' ms';
        document.getElementById('kpiAvgMs').textContent = d.traffic.avgLatencyMs + ' ms';
        document.getElementById('kpiTrafficOut').textContent = fmtBytes(d.traffic.totalBytesSent);
        document.getElementById('kpiTrafficIn').textContent = 'in ' + fmtBytes(d.traffic.totalBytesReceived);

        document.getElementById('kpiCacheHit').textContent = d.cache.hitRatePercent + '%';
        document.getElementById('kpiSearchCache').textContent = d.cache.search.size.toLocaleString();
        document.getElementById('kpiSubCache').textContent = (d.cache.subtitles.diskFiles || 0).toLocaleString();
        document.getElementById('kpiRam').textContent = Math.round(d.system.rssBytes / (1024 * 1024)) + ' MB';

        const dl7 = d.downloaders?.active7d || { unique: 0, conversionPercent: 0, searchOnly: 0 };
        const dl24 = d.downloaders?.active24h || { unique: 0 };
        document.getElementById('kpiConv7d').textContent = dl7.conversionPercent + '%';
        document.getElementById('kpiDl7d').textContent = dl7.unique.toLocaleString();
        document.getElementById('kpiRenderReqs').textContent = (d.render?.redirectRequests || 0).toLocaleString();
        document.getElementById('kpiRenderSaved').textContent = fmtBytes(d.render?.offloadedBytes || 0);

        // Health dot + Ops error badge
        const totalErr1h = Object.values(d.traffic.byRoute || {}).reduce((s, r) => s + (r.errors1h || 0), 0);
        const logIssues = (d.accessLog?.droppedRecords || 0) + (d.accessLog?.writeErrors || 0);
        const badgeEl = document.getElementById('opsErrBadge');
        if (totalErr1h + logIssues > 0) {
          badgeEl.style.display = 'inline-block';
          badgeEl.textContent = totalErr1h + logIssues > 99 ? '99+' : String(totalErr1h + logIssues);
        } else {
          badgeEl.style.display = 'none';
        }
        const dot = document.getElementById('healthDot');
        dot.className = 'status-dot' + (logIssues > 0 ? ' err' : totalErr1h > 25 ? ' warn' : '');

        // Chart
        const st = d.traffic.byStatus;
        document.getElementById('statusSummary').textContent =
          '2xx ' + st['2xx'] + ' · 3xx ' + st['3xx'] + ' · 4xx ' + st['4xx'] + ' · 5xx ' + st['5xx'];
        const barsEl = document.getElementById('barsContainer');
        barsEl.innerHTML = '';
        const maxReq = Math.max(1, ...d.timeline60m.map((x) => x.requests));
        d.timeline60m.forEach((b, idx) => {
          const col = document.createElement('div');
          col.className = 'bar-col' + (idx === d.timeline60m.length - 1 ? ' current' : '');
          col.style.height = (b.requests === 0 ? 2 : Math.max(6, Math.round((b.requests / maxReq) * 100))) + '%';
          let usedPct = 0;
          if ((b.errors || 0) > 0 && b.requests > 0) {
            const seg = document.createElement('div');
            seg.className = 'bar-seg-error';
            const h = Math.min(100, Math.max(12, Math.round((b.errors / b.requests) * 100)));
            seg.style.height = h + '%';
            usedPct += h;
            col.appendChild(seg);
          }
          if ((b.renderRequests || 0) > 0 && b.requests > 0 && usedPct < 100) {
            const seg = document.createElement('div');
            seg.className = 'bar-seg-render';
            seg.style.height = Math.min(100 - usedPct, Math.max(12, Math.round((b.renderRequests / b.requests) * 100))) + '%';
            col.appendChild(seg);
          }
          const t = b.ts ? fmtLocalHM(b.ts) : b.label;
          col.title = t + ' — ' + b.requests + ' reqs (' + (b.renderRequests || 0) + ' render, ' + (b.errors || 0) + ' err · ' + fmtBytes(b.bytesSent) + ', ' + b.uniqueUsers + 'u)';
          barsEl.appendChild(col);
        });
        if (d.timeline60m.length > 0) {
          document.getElementById('axisStart').textContent = fmtLocalHM(d.timeline60m[0].ts);
          document.getElementById('axisEnd').textContent = fmtLocalHM(d.timeline60m[d.timeline60m.length - 1].ts);
        }

        // Route table
        document.getElementById('routeTableBody').innerHTML = Object.entries(d.traffic.byRoute)
          .filter(([k, rm]) => rm.count > 0 || k !== 'other')
          .map(([k, rm]) => {
            const avg = rm.count > 0 ? Math.round(rm.totalMs / rm.count) + ' ms' : '-';
            const rl = (d.latencyDistributions?.routes?.[k]) || {};
            const p95 = rl.sampleCount > 0 ? rl.p95Ms + ' ms' : '-';
            const err1h = rm.errors1h || 0;
            const errCell = err1h > 0
              ? '<span class="status-err">' + err1h + '</span> <span class="meta">(' + rm.errors + ')</span>'
              : rm.errors > 0
                ? '<span class="status-ok">0</span> <span class="meta">(' + rm.errors + ')</span>'
                : '0';
            return '<tr>' +
              '<td>' + escapeHtml(ROUTE_NAMES[k] || k) + '</td>' +
              '<td class="num">' + rm.count.toLocaleString() + '</td>' +
              '<td class="num">' + fmtBytes(rm.bytesSent) + '</td>' +
              '<td class="num hide-sm">' + avg + '</td>' +
              '<td class="num hide-sm">' + p95 + '</td>' +
              '<td class="num">' + errCell + '</td>' +
              '</tr>';
          }).join('');

        // Overview quick cards
        document.getElementById('overviewProviders').innerHTML = renderProviderList(d, false);
        const countries = d.users.topCountries || [];
        const maxCountry = Math.max(1, ...countries.map((c) => c.count));
        document.getElementById('countryPills').innerHTML = countries.length
          ? kvRows(countries.slice(0, 8).map((c) => [
              escapeHtml(c.country) + '<span class="bar-inline" style="width:' + Math.max(6, Math.round((c.count / maxCountry) * 56)) + 'px"></span>',
              c.count.toLocaleString()
            ]))
          : '<div class="empty-state">No visitors yet</div>';
        renderAccessLogCard(d.accessLog, 'overviewLogBadge', 'overviewAccessLog');

        // Product KPIs & cards
        const pb = d.playback || {};
        const totalFetches = (pb.subFetches || 0) + (pb.translateUserHits || 0) + (pb.dualUserHits || 0);
        const ratio = pb.searches > 0 ? ((totalFetches / pb.searches) * 100).toFixed(1) + '%' : '0%';
        document.getElementById('kpiProdDl24h').textContent = dl24.unique.toLocaleString();
        document.getElementById('kpiProdDl7d').textContent = dl7.unique.toLocaleString();
        document.getElementById('kpiProdSearchOnly').textContent = (dl7.searchOnly || 0).toLocaleString();
        document.getElementById('kpiProdFetchRatio').textContent = ratio;
        document.getElementById('kpiProdSearches').textContent = (pb.searches || 0).toLocaleString();
        document.getElementById('kpiProdSubFetch').textContent = (pb.subFetches || 0).toLocaleString();
        document.getElementById('kpiProdRetD1').textContent = (d.retention?.d1?.ratePercent || 0) + '%';
        document.getElementById('kpiProdRetD7').textContent = (d.retention?.d7?.ratePercent || 0) + '%';
        document.getElementById('kpiProdRetD30').textContent = (d.retention?.d30?.ratePercent || 0) + '%';
        document.getElementById('kpiProdStars').textContent = (d.starClicks?.total || 0).toLocaleString();
        document.getElementById('kpiProdStarUsers').textContent = (d.starClicks?.uniqueUsers || 0).toLocaleString();
        document.getElementById('kpiProdCfgViews').textContent = (d.configureFunnel?.views?.total || 0).toLocaleString();
        document.getElementById('kpiProdInstallClicks').textContent = (d.configureFunnel?.installClicks?.total || 0).toLocaleString();

        document.getElementById('playbackSummary').textContent = ratio + ' fetch/search';
        const qaSub = d.qualityQa?.sub || {};
        const qaTr = d.qualityQa?.translate || {};
        const sf = d.syncFeedback || {};
        document.getElementById('playbackPills').innerHTML = kvRows([
          ['Searches (/subtitles)', (pb.searches || 0).toLocaleString()],
          ['Subtitle downloads (/sub)', (pb.subFetches || 0).toLocaleString()],
          ['Translate hits (cache)', (pb.translateUserHits || 0).toLocaleString() + ' <span class="meta">(' + (pb.translateCacheHits || 0).toLocaleString() + ' hit)</span>'],
          ['Dual hits (cache)', (pb.dualUserHits || 0).toLocaleString() + ' <span class="meta">(' + (pb.dualCacheHits || 0).toLocaleString() + ' hit)</span>'],
          ['Prewarm translate / dual', (pb.prewarmTranslateStarted || 0).toLocaleString() + ' / ' + (pb.prewarmDualStarted || 0).toLocaleString()],
          ['QA /sub pass / fail', (qaSub.passed || 0).toLocaleString() + ' / ' + (qaSub.failed || 0).toLocaleString()],
          ['QA /translate pass / fail', (qaTr.passed || 0).toLocaleString() + ' / ' + (qaTr.failed || 0).toLocaleString()],
          ['Smart learning switches', (sf.switchesDetected || 0).toLocaleString() + ' <span class="meta">(adj ' + (sf.activeAdjustments || 0).toLocaleString() + ')</span>']
        ]);

        const f7 = d.features?.active7d || {};
        const ft = d.features?.total || {};
        document.getElementById('featureSummary').textContent = (f7.uniqueConfigs || 0).toLocaleString() + ' / ' + (ft.uniqueConfigs || 0).toLocaleString() + ' cfg';
        const pair = (k) => (f7[k] || 0).toLocaleString() + ' <span class="meta">/ ' + (ft[k] || 0).toLocaleString() + '</span>';
        document.getElementById('featurePills').innerHTML = kvRows([
          ['Dual subtitles', pair('dual')],
          ['AI fallback / always / off', (f7.aiFallback || 0) + ' / ' + (f7.aiAlways || 0) + ' / ' + (f7.aiOff || 0)],
          ['BYOK OS / SubDL', (f7.hasOsKey || 0) + ' / ' + (f7.hasSubdlKey || 0)],
          ['Proxy disabled', pair('proxyOff')],
          ['Users sub / tr / dual', (f7.usersWithSubFetch || 0) + ' / ' + (f7.usersWithTranslate || 0) + ' / ' + (f7.usersWithDual || 0)]
        ]);

        const r = d.retention || {};
        const q = d.usageQuantiles || {};
        const dr = q.dailyRequests || { p50: 0, p95: 0, max: 0 };
        const pk = q.peakDailyRequests || { p50: 0, p95: 0, max: 0 };
        const lt = q.lifetimeRequests || { p50: 0, p95: 0, max: 0 };
        const fmtRet = (b) => b ? b.ratePercent + '% <span class="meta">(' + b.retained + '/' + b.eligible + ')</span>' : '-';
        const retRows = [
          ['D1 / D7 / D30', fmtRet(r.d1) + ' · ' + (r.d7?.ratePercent || 0) + '% · ' + (r.d30?.ratePercent || 0) + '%'],
          ['Today reqs p50/p95/max', dr.p50 + ' / ' + dr.p95 + ' / ' + dr.max + ' <span class="meta">(' + (q.activeTodayUsers || 0) + 'u)</span>'],
          ['Peak daily p50/p95/max', pk.p50 + ' / ' + pk.p95 + ' / ' + pk.max],
          ['Lifetime p50/p95/max', lt.p50 + ' / ' + lt.p95 + ' / ' + lt.max]
        ];
        (r.weeklyCohorts || []).slice(-4).reverse().forEach((c) => {
          retRows.push([
            escapeHtml(c.week) + ' (' + c.users + 'u)',
            'D1 ' + (c.d1Eligible ? Math.round((c.d1Retained / c.d1Eligible) * 100) + '%' : '-') +
            ' <span class="meta">D7 ' + (c.d7Eligible ? Math.round((c.d7Retained / c.d7Eligible) * 100) + '%' : '-') + '</span>'
          ]);
        });
        document.getElementById('retentionPills').innerHTML = kvRows(retRows);

        const bySrc = d.starClicks?.bySource || {};
        document.getElementById('starSummary').textContent = (d.starClicks?.total || 0).toLocaleString() + ' clicks · ' + (d.starClicks?.uniqueUsers || 0).toLocaleString() + 'u';
        document.getElementById('starPills').innerHTML = kvRows(
          Object.entries(STAR_LABELS).map(([k, label]) => [label, (bySrc[k] || 0).toLocaleString()])
        );

        // Content & AI
        renderLanguagesTable(d);
        if (d.aiUsage) {
          document.getElementById('aiUsagePills').innerHTML = kvRows(
            Object.entries(AI_TASK_LABELS).map(([k, label]) => {
              const b = d.aiUsage[k] || { calls: 0, errors: 0, totalMs: 0, inputTokens: 0, outputTokens: 0, prewarmCalls: 0, userCalls: 0 };
              const avg = b.calls > 0 ? Math.round(b.totalMs / b.calls) + ' ms' : '-';
              const errBadge = b.errors > 0 ? ' · <span class="status-err">' + b.errors + ' err</span>' : '';
              return [
                label + ' <span class="meta">(' + (b.userCalls || 0) + 'u/' + (b.prewarmCalls || 0) + 'p)</span>',
                b.calls.toLocaleString() + ' <span class="meta">(' + avg + ', ' + (b.inputTokens || 0).toLocaleString() + '→' + (b.outputTokens || 0).toLocaleString() + ' tok' + errBadge + ')</span>'
              ];
            })
          );
        }
        if (d.translations) {
          const originRows = d.translationByOrigin
            ? ['user', 'prewarm'].map((o) => {
                const oSt = d.translationByOrigin[o] || { count: 0, errors: 0, totalMs: 0 };
                const avg = oSt.count > 0 ? Math.round(oSt.totalMs / oSt.count) + ' ms' : '-';
                return ['Origin: ' + o, oSt.count.toLocaleString() + ' <span class="meta">(' + avg + ')</span>'];
              })
            : [];
          const engineRows = Object.entries(TRANSLATION_LABELS).map(([k, label]) => {
            const eSt = d.translations[k] || { count: 0, errors: 0, totalMs: 0 };
            const avg = eSt.count > 0 ? Math.round(eSt.totalMs / eSt.count) + ' ms' : '-';
            const errBadge = eSt.errors > 0 ? ' · <span class="status-err">' + eSt.errors + ' err</span>' : '';
            return [label, eSt.count.toLocaleString() + ' <span class="meta">(' + avg + errBadge + ')</span>'];
          });
          document.getElementById('translationPills').innerHTML = kvRows(engineRows.concat(originRows));
        }
        document.getElementById('mediaPills').innerHTML = (d.topMedia || []).length
          ? d.topMedia.map((x) => {
              const label = escapeHtml(x.imdbId) + ' <span class="meta">(' + escapeHtml(x.type) + ')</span>';
              const body = /^tt\d+$/.test(String(x.imdbId || ''))
                ? '<a href="https://www.imdb.com/title/' + encodeURIComponent(x.imdbId) + '/" target="_blank" rel="noopener">' + label + '</a>'
                : '<span>' + label + '</span>';
              return '<div class="kv-row">' + body + '<span class="kv-val">' + x.count.toLocaleString() + '</span></div>';
            }).join('')
          : '<div class="empty-state">No titles queried yet</div>';

        // Ops & Logs
        document.getElementById('opsProviderPills').innerHTML = renderProviderList(d, true);
        const wq = d.wyzieQuota;
        const wBadge = document.getElementById('wyzieStatusBadge');
        const wBox = document.getElementById('wyzieQuotaPills');
        if (wq && wq.configured) {
          wBadge.textContent = String(wq.status || 'ok').toUpperCase();
          wBadge.className = 'badge ' + (wq.status === 'ok' ? 'ok' : (wq.status === 'low' || wq.status === 'cooldown') ? 'warn' : 'err');
          const rows = [
            ['Total remaining', typeof wq.totalBalance === 'number' ? wq.totalBalance.toLocaleString() : 'syncing...'],
            ['Session / today', (wq.billedRequestsSession || 0).toLocaleString() + ' / ' + (wq.totalDailyUsed || 0).toLocaleString()]
          ];
          (wq.keys || []).forEach((k) => {
            const role = k.held ? 'held' : k.depleted ? 'depleted' : k.active ? 'active' : 'standby';
            const cls = k.held || k.depleted ? 'status-err' : k.active ? 'status-ok' : 'meta';
            rows.push([
              '<span class="mono">#' + k.slot + ' ' + escapeHtml(k.maskedKey) + '</span> <span class="' + cls + '">(' + role + ')</span>',
              typeof k.balance === 'number' ? k.balance.toLocaleString() : '-'
            ]);
          });
          wBox.innerHTML = kvRows(rows);
        } else {
          wBadge.textContent = 'unconfigured';
          wBadge.className = 'badge';
          wBox.innerHTML = '<div class="empty-state">No Wyzie Pro API keys configured.</div>';
        }

        const expStats = d.latencyDistributions?.searchExperiment || {};
        const expOut = d.latencyDistributions?.searchExperimentOutcomes || {};
        document.getElementById('searchExperimentPills').innerHTML = kvRows(['control', 'budget'].map((arm) => {
          const s = expStats[arm] || { sampleCount: 0, p50Ms: 0, p95Ms: 0 };
          const o = expOut[arm] || { emptyResponses: 0, subtitlesReturned: 0 };
          return [arm, s.sampleCount.toLocaleString() + ' <span class="meta">(' + s.p50Ms + '/' + s.p95Ms + ' ms · ' + o.emptyResponses + ' empty · ' + o.subtitlesReturned + ' subs)</span>'];
        }));

        renderAccessLogCard(d.accessLog, 'opsLogBadge', 'opsAccessLog');

        lastSnapshot = d;
        renderEventsTable(d);
      } catch (_err) {
        ind.textContent = 'Offline · retrying';
        document.getElementById('healthDot').className = 'status-dot err';
      }
    }

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
}
