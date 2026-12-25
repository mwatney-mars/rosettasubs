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
      --bg-deep: #0f0f10;
      --bg: #141415;
      --card: #19191b;
      --raised: #232325;
      --bar-neutral: #2c2c30;
      --bar-current: #52525b;
      --hairline: rgba(237, 237, 237, 0.08);
      --text: #ededed;
      --text-secondary: #a1a1a6;
      --muted: #85858b;
      --accent: #e5a93c;
      --positive: #4cc38a;
      --negative: #e5484d;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
    }

    * {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      max-width: 100%;
      overflow-x: hidden;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      font-size: 14px;
      line-height: 20px;
      font-weight: 400;
      -webkit-font-smoothing: antialiased;
    }

    .container {
      width: 100%;
      max-width: 1520px;
      margin: 0 auto;
      padding: 0 clamp(12px, 2.5vw, 32px) 48px;
    }

    header.topbar {
      min-height: 56px;
      padding: 12px 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px 16px;
      border-bottom: 1px solid var(--hairline);
      margin-bottom: 20px;
    }

    .title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .topbar-right {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px 16px;
    }

    .title-row img {
      width: 28px;
      height: 28px;
      border-radius: 6px;
      flex-shrink: 0;
    }

    h1 {
      margin: 0;
      font-size: clamp(15px, 1.5vw, 16px);
      line-height: 20px;
      font-weight: 500;
      color: var(--text);
      white-space: nowrap;
    }

    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--positive);
      display: inline-block;
      flex-shrink: 0;
    }

    .meta-status {
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }

    /* Responsive Auto-Fit Stat Cards */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }

    @media (max-width: 480px) {
      .kpi-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px;
      }
    }

    .card {
      background: var(--card);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: clamp(14px, 2vw, 20px);
      min-width: 0;
      overflow: hidden;
    }

    .kpi-label {
      font-size: 12px;
      line-height: 16px;
      color: var(--text-secondary);
      font-weight: 400;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .kpi-value {
      font-size: clamp(20px, 2.2vw, 28px);
      line-height: 1.15;
      font-weight: 500;
      margin: 6px 0;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }

    .kpi-sub {
      font-size: 12px;
      line-height: 18px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      white-space: normal;
      word-break: break-word;
    }

    .kpi-sub strong {
      color: var(--text-secondary);
      font-weight: 500;
    }

    /* Main Chart + Route Table */
    .main-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.35fr) minmax(460px, 1fr);
      gap: 16px;
      margin-bottom: 16px;
      align-items: stretch;
    }

    .card-chart {
      display: flex;
      flex-direction: column;
    }

    @media (max-width: 1120px) {
      .main-grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    h2 {
      margin: 0 0 12px;
      font-size: 14px;
      line-height: 20px;
      font-weight: 500;
      color: var(--text);
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px;
    }

    .bars {
      display: flex;
      align-items: flex-end;
      gap: clamp(2px, 0.35vw, 4px);
      flex: 1 1 auto;
      min-height: 210px;
      padding-top: 16px;
      border-bottom: 1px solid var(--hairline);
      background-image: linear-gradient(to bottom, var(--hairline) 1px, transparent 1px);
      background-size: 100% 25%;
      width: 100%;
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

    .bar-col.current {
      background: var(--bar-current);
    }

    .bar-seg-error {
      width: 100%;
      background: var(--negative);
      min-height: 2px;
      flex-shrink: 0;
    }

    .bar-seg-render {
      width: 100%;
      background: var(--accent);
      min-height: 2px;
      flex-shrink: 0;
    }

    .bar-col:hover {
      opacity: 0.8;
    }

    .chart-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
    }

    .chart-legend {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 12px;
      line-height: 16px;
      color: var(--text-secondary);
    }

    .legend-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .legend-swatch {
      width: 8px;
      height: 8px;
      border-radius: 2px;
      display: inline-block;
    }

    .chart-axis {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      margin-top: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
    }

    /* Bottom Grid: Ranked Lists + Live Stream */
    .bottom-grid {
      display: grid;
      grid-template-columns: minmax(280px, 1fr) minmax(0, 2.35fr);
      gap: 16px;
      align-items: stretch;
    }

    .card-events {
      display: flex;
      flex-direction: column;
      height: 100%;
    }

    .side-stack {
      display: grid;
      grid-template-columns: 1fr;
      gap: 16px;
      min-width: 0;
    }

    @media (max-width: 1080px) {
      .bottom-grid {
        grid-template-columns: minmax(0, 1fr);
      }
      .side-stack {
        grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      }
    }

    .table-wrap {
      width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
      line-height: 20px;
      font-variant-numeric: tabular-nums;
    }

    th, td {
      text-align: left;
      height: 36px;
      padding: 0 6px;
      border-bottom: 1px solid var(--hairline);
      white-space: nowrap;
    }

    th:first-child,
    td:first-child {
      padding-left: 0;
    }

    th:last-child,
    td:last-child {
      padding-right: 0;
    }

    th.path-col,
    td.path-cell {
      width: 100%;
      max-width: 0;
      min-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    @media (max-width: 640px) {
      .hide-sm {
        display: none;
      }
      th, td {
        padding: 0 6px;
      }
    }

    th {
      color: var(--muted);
      font-weight: 400;
      font-size: 12px;
      line-height: 16px;
    }

    td.num, th.num {
      text-align: right;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }

    .rank-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .rank-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 28px;
      font-size: 13px;
      line-height: 20px;
      color: var(--text-secondary);
      border-bottom: 1px solid var(--hairline);
    }

    .rank-row strong {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      font-weight: 400;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }

    .status-ok { color: var(--positive); }
    .status-warn { color: var(--accent); }
    .status-err { color: var(--negative); }

    .mono {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      font-variant-numeric: tabular-nums;
    }

    a {
      color: var(--text-secondary);
      text-decoration: none;
    }

    a:hover {
      color: var(--text);
    }

    .table-scroll {
      flex: 1 1 auto;
      max-height: 1380px;
      overflow-y: auto;
    }

    .filter-pills {
      display: inline-flex;
      gap: 4px;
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
      font-size: 12px;
      line-height: 16px;
      padding: 3px 8px;
      border-radius: 4px;
      cursor: pointer;
    }

    .filter-btn.active {
      background: var(--raised);
      color: var(--text);
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <div class="title-row">
        <img src="/logo.svg" alt="RosettaSubs" />
        <h1>RosettaSubs Observability</h1>
        <span class="meta-status">v1.1.8</span>
        <span class="status-dot" title="LAN private telemetry active"></span>
      </div>
      <div class="topbar-right">
        <span id="uptimeText" class="meta-status">Loading metrics</span>
        <span id="refreshIndicator" class="meta-status">3s interval</span>
      </div>
    </header>

    <div class="kpi-grid">
      <div class="card">
        <div class="kpi-label">Active users (24h)</div>
        <div id="kpiUsers24h" class="kpi-value">0</div>
        <div class="kpi-sub">5m <strong id="kpiUsers5m">0</strong> • 1h <strong id="kpiUsers1h">0</strong> • Total <strong id="kpiUsersTotal">0</strong></div>
      </div>
      <div class="card">
        <div class="kpi-label">Requests</div>
        <div id="kpiReqTotal" class="kpi-value">0</div>
        <div class="kpi-sub">Now <strong id="kpiReqMin">0</strong>/min • 60m <strong id="kpiReq60m">0</strong></div>
      </div>
      <div class="card">
        <div class="kpi-label">Egress traffic</div>
        <div id="kpiTrafficOut" class="kpi-value">0 B</div>
        <div class="kpi-sub">In <strong id="kpiTrafficIn">0 B</strong> • Avg <strong id="kpiAvgMs">0 ms</strong> (p95 <strong id="kpiP95Ms">0 ms</strong>)</div>
      </div>
      <div class="card">
        <div class="kpi-label">Cache hit rate</div>
        <div id="kpiCacheHit" class="kpi-value">0%</div>
        <div class="kpi-sub">Search <strong id="kpiSearchCache">0</strong> • Disk <strong id="kpiSubCache">0</strong> • RAM <strong id="kpiRam">0 MB</strong></div>
      </div>
      <div class="card">
        <div class="kpi-label">Render redirects</div>
        <div id="kpiRenderReqs" class="kpi-value">0</div>
        <div class="kpi-sub">Users <strong id="kpiRenderUsers">0</strong> • Saved <strong id="kpiRenderSaved">0 B</strong></div>
      </div>
    </div>

    <div class="main-grid">
      <div class="card card-chart">
        <h2>
          <span>Requests per minute (last 60 minutes)</span>
          <span class="chart-meta">
            <span class="chart-legend">
              <span class="legend-item"><span class="legend-swatch" style="background: var(--bar-current)"></span>Direct</span>
              <span class="legend-item"><span class="legend-swatch" style="background: var(--accent)"></span>Render</span>
              <span class="legend-item"><span class="legend-swatch" style="background: var(--negative)"></span>Errors</span>
            </span>
            <span id="statusSummary" class="meta-status"></span>
          </span>
        </h2>
        <div id="barsContainer" class="bars"></div>
        <div class="chart-axis">
          <span id="axisStart">-59m</span>
          <span>-30m</span>
          <span id="axisEnd">Now</span>
        </div>
      </div>

      <div class="card">
        <h2>Traffic by route</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Endpoint</th>
                <th class="num">Reqs</th>
                <th class="num">Egress</th>
                <th class="num hide-sm">Avg</th>
                <th class="num hide-sm">P95</th>
                <th class="num" title="Errors in last 1h (all-time historical errors in parentheses)">Err 1h (All)</th>
              </tr>
            </thead>
            <tbody id="routeTableBody"></tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="bottom-grid">
      <div class="side-stack">
        <div class="card">
          <h2>
            <span>Star clicks</span>
            <span id="starSummary" class="meta-status">0 total</span>
          </h2>
          <div id="starPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Translation engines</h2>
          <div id="translationPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>
            <span>Playback vs search</span>
            <span id="playbackSummary" class="meta-status">0%</span>
          </h2>
          <div id="playbackPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>
            <span>Feature adoption (7d / all)</span>
            <span id="featureSummary" class="meta-status">0 cfg</span>
          </h2>
          <div id="featurePills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>AI usage &amp; tokens</h2>
          <div id="aiUsagePills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>
            <span>Retention &amp; quantiles</span>
            <span class="meta-status">rolling</span>
          </h2>
          <div id="retentionPills" class="rank-list"></div>
        </div>
        <div class="card" id="wyzieQuotaCard" style="display:none">
          <h2>
            <span>Wyzie Pro Quota</span>
            <span id="wyzieStatusBadge" class="meta-status">-</span>
          </h2>
          <div id="wyzieQuotaPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Upstream providers</h2>
          <div id="providerPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Subtitle search A/B</h2>
          <div id="searchExperimentPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Top languages (searched)</h2>
          <div id="langPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Played languages (served)</h2>
          <div id="playedLangPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Language coverage (empty %)</h2>
          <div id="langCoveragePills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Top countries</h2>
          <div id="countryPills" class="rank-list"></div>
        </div>
        <div class="card">
          <h2>Most requested titles</h2>
          <div id="mediaPills" class="rank-list"></div>
        </div>
      </div>

      <div class="card card-events">
        <h2>
          <span>Recent requests</span>
          <span class="filter-pills">
            <button type="button" id="filterAllBtn" class="filter-btn active">All</button>
            <button type="button" id="filterErrBtn" class="filter-btn">Errors only</button>
          </span>
        </h2>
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
    </div>
  </div>

  <script>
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

    function pad2(n) {
      return String(n).padStart(2, '0');
    }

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
      return (
        dt.getFullYear() +
        '-' +
        pad2(dt.getMonth() + 1) +
        '-' +
        pad2(dt.getDate()) +
        ' ' +
        fmtLocalTime(dt)
      );
    }

    const ROUTE_NAMES = {
      subtitles: 'Subtitles (/subtitles)',
      subProxy: 'SRT proxy (/sub)',
      dual: 'Dual track (/dual)',
      translate: 'AI translate (/translate)',
      configure: 'Configure (/configure)',
      manifest: 'Manifest (/manifest)',
      transcribe: 'Transcribe (/api)',
      other: 'Other (404)'
    };

    const TRANSLATION_LABELS = {
      cacheHit: 'Disk / RAM cache hit (translate)',
      dualCacheHit: 'Disk / RAM cache hit (dual)',
      freeBuiltIn: 'Built-in primary (Google)',
      geminiByok: 'Gemini BYOK (429 rescue)',
      openaiByok: 'OpenAI BYOK (429 rescue)',
      quotaFallback: 'Cooldown recovery (Google)'
    };

    const AI_TASK_LABELS = {
      translate: 'Translate (LLM)',
      annotate: 'Idiom annotate',
      transcribe: 'Audio transcribe'
    };

    function escapeHtml(s) {
      return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    const PROVIDER_LABELS = {
      osv3: 'OpenSubtitles v3 (Stremio)',
      wyzie: 'Wyzie API',
      opensubtitles: 'OpenSubtitles REST',
      subdl: 'SubDL API'
    };

    const STAR_LABELS = {
      pre: '★ Give it a star (pre-install)',
      post: '★ Star CTA (post-install)',
      topbar: '★ Topbar star badge',
      github: '★ GitHub repository'
    };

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

    function renderEventsTable(d) {
      const eventsBody = document.getElementById('eventsBody');
      eventsBody.innerHTML = '';
      const list = showErrorsOnly ? (d.recentErrors || []) : (d.recentEvents || []);
      if (list.length === 0) {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td colspan="7" class="meta-status">' + (showErrorsOnly ? 'No errors recorded in buffer' : 'No requests yet') + '</td>';
        eventsBody.appendChild(tr);
        return;
      }
      list.forEach((ev) => {
        const tr = document.createElement('tr');
        const stClass = ev.status >= 500 ? 'status-err' : ev.status >= 400 ? 'status-warn' : 'status-ok';
        const srcTag = (ev.viaRender ? ' • <span class="status-warn">render</span>' : '') +
          (ev.searchExperiment ? ' • <span class="meta-status">' + ev.searchExperiment + '</span>' : '');
        const safePath = ev.path
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
        tr.innerHTML =
          '<td class="mono">' + fmtLocalTime(ev.ts) + '</td>' +
          '<td>' + ev.route + srcTag + '</td>' +
          '<td class="mono path-cell" title="' + safePath + '">' + safePath + '</td>' +
          '<td class="num ' + stClass + '">' + ev.status + '</td>' +
          '<td class="num hide-sm">' + ev.durationMs + ' ms</td>' +
          '<td class="num hide-sm">' + fmtBytes(ev.bytesSent) + '</td>' +
          '<td class="mono">' + ev.country + ' • ' + ev.clientHash.slice(0, 8) + '</td>';
        eventsBody.appendChild(tr);
      });
    }

    async function refresh() {
      const ind = document.getElementById('refreshIndicator');
      try {
        const sep = window.location.search ? '&' : '?';
        const res = await fetch('/api/stats' + (window.location.search || '') + sep + '_t=' + Date.now(), {
          cache: 'no-store'
        });
        if (!res.ok) {
          ind.textContent = 'HTTP ' + res.status + ' • retrying';
          return;
        }
        const d = await res.json();
        ind.textContent = 'Updated ' + fmtLocalTime(d.now) + ' • 3s';

        document.getElementById('uptimeText').textContent =
          'Uptime ' + fmtUptime(d.uptimeSeconds) + ' • Metrics since ' + fmtLocalDateTime(d.startedAt);

        document.getElementById('kpiUsers24h').textContent = d.users.active24h.toLocaleString();
        document.getElementById('kpiUsers5m').textContent = d.users.active5m.toLocaleString();
        document.getElementById('kpiUsers1h').textContent = d.users.active1h.toLocaleString();
        document.getElementById('kpiUsersTotal').textContent = (
          d.users.lifetimeUnique ?? d.users.totalUnique
        ).toLocaleString();

        document.getElementById('kpiReqTotal').textContent = d.traffic.totalRequests.toLocaleString();
        document.getElementById('kpiReqMin').textContent = d.traffic.requestsLastMinute.toLocaleString();
        document.getElementById('kpiReq60m').textContent = d.traffic.requestsLast60m.toLocaleString();

        document.getElementById('kpiTrafficOut').textContent = fmtBytes(d.traffic.totalBytesSent);
        document.getElementById('kpiTrafficIn').textContent = fmtBytes(d.traffic.totalBytesReceived);
        document.getElementById('kpiAvgMs').textContent = d.traffic.avgLatencyMs + ' ms';
        document.getElementById('kpiP95Ms').textContent = d.traffic.p95LatencyMs + ' ms';

        document.getElementById('kpiCacheHit').textContent = d.cache.hitRatePercent + '%';
        document.getElementById('kpiSearchCache').textContent = d.cache.search.size.toLocaleString();
        const diskFiles = d.cache.subtitles.diskFiles || 0;
        const diskBytes = d.cache.subtitles.diskBytes || 0;
        document.getElementById('kpiSubCache').textContent =
          diskFiles.toLocaleString() + ' (' + fmtBytes(diskBytes) + ')';
        document.getElementById('kpiRam').textContent = Math.round(d.system.rssBytes / (1024 * 1024)) + ' MB';

        if (d.render) {
          document.getElementById('kpiRenderReqs').textContent = d.render.redirectRequests.toLocaleString();
          document.getElementById('kpiRenderUsers').textContent = d.render.legacyUsersTotal.toLocaleString();
          document.getElementById('kpiRenderSaved').textContent = fmtBytes(d.render.offloadedBytes);
        }

        const st = d.traffic.byStatus;
        document.getElementById('statusSummary').textContent =
          '2xx ' + st['2xx'] + ' • 3xx ' + st['3xx'] + ' • 4xx ' + st['4xx'] + ' • 5xx ' + st['5xx'];

        const barsEl = document.getElementById('barsContainer');
        barsEl.innerHTML = '';
        const maxReq = Math.max(1, ...d.timeline60m.map((x) => x.requests));
        d.timeline60m.forEach((b, idx) => {
          const col = document.createElement('div');
          const isCurrent = idx === d.timeline60m.length - 1;
          col.className = 'bar-col' + (isCurrent ? ' current' : '');
          const pct = b.requests === 0 ? 2 : Math.max(6, Math.round((b.requests / maxReq) * 100));
          col.style.height = pct + '%';
          const errReqs = b.errors || 0;
          const renderReqs = b.renderRequests || 0;
          let usedPct = 0;
          if (errReqs > 0 && b.requests > 0) {
            const errSeg = document.createElement('div');
            errSeg.className = 'bar-seg-error';
            const errPct = Math.min(100, Math.max(12, Math.round((errReqs / b.requests) * 100)));
            errSeg.style.height = errPct + '%';
            usedPct += errPct;
            col.appendChild(errSeg);
          }
          if (renderReqs > 0 && b.requests > 0 && usedPct < 100) {
            const renderSeg = document.createElement('div');
            renderSeg.className = 'bar-seg-render';
            const rawRenderPct = Math.max(12, Math.round((renderReqs / b.requests) * 100));
            const renderPct = Math.min(100 - usedPct, rawRenderPct);
            renderSeg.style.height = renderPct + '%';
            col.appendChild(renderSeg);
          }
          const directReqs = Math.max(0, b.requests - renderReqs);
          const barTime = b.ts ? fmtLocalHM(b.ts) : b.label;
          col.title =
            barTime +
            ' — ' +
            b.requests +
            ' reqs (' +
            directReqs +
            ' direct, ' +
            renderReqs +
            ' via Render, ' +
            errReqs +
            ' err • ' +
            fmtBytes(b.bytesSent) +
            ', ' +
            b.uniqueUsers +
            ' users)';
          barsEl.appendChild(col);
        });
        if (d.timeline60m.length > 0) {
          const firstBar = d.timeline60m[0];
          const lastBar = d.timeline60m[d.timeline60m.length - 1];
          document.getElementById('axisStart').textContent = firstBar.ts ? fmtLocalHM(firstBar.ts) : firstBar.label;
          document.getElementById('axisEnd').textContent = lastBar.ts ? fmtLocalHM(lastBar.ts) : lastBar.label;
        }

        const routeBody = document.getElementById('routeTableBody');
        routeBody.innerHTML = '';
        Object.entries(d.traffic.byRoute).forEach(([key, rm]) => {
          if (rm.count === 0 && key === 'other') return;
          const tr = document.createElement('tr');
          const avg = rm.count > 0 ? Math.round(rm.totalMs / rm.count) + ' ms' : '-';
          const routeLatency = (d.latencyDistributions && d.latencyDistributions.routes[key]) || {};
          const p95 = routeLatency.sampleCount > 0 ? routeLatency.p95Ms + ' ms' : '-';
          const err1h = rm.errors1h || 0;
          const errCell =
            err1h > 0
              ? '<span class="status-err">' + err1h + '</span> <span class="meta-status">(' + rm.errors + ')</span>'
              : rm.errors > 0
                ? '<span class="status-ok">0</span> <span class="meta-status">(' + rm.errors + ')</span>'
                : '0';
          tr.innerHTML =
            '<td>' + (ROUTE_NAMES[key] || key) + '</td>' +
            '<td class="num">' + rm.count.toLocaleString() + '</td>' +
            '<td class="num">' + fmtBytes(rm.bytesSent) + '</td>' +
            '<td class="num hide-sm">' + avg + '</td>' +
            '<td class="num hide-sm">' + p95 + '</td>' +
            '<td class="num">' + errCell + '</td>';
          routeBody.appendChild(tr);
        });

        const starPills = document.getElementById('starPills');
        if (d.starClicks && starPills) {
          const bySrc = d.starClicks.bySource || {};
          document.getElementById('starSummary').textContent =
            (d.starClicks.total || 0).toLocaleString() +
            ' clicks • ' +
            (d.starClicks.uniqueUsers || 0).toLocaleString() +
            ' users';
          starPills.innerHTML = Object.entries(STAR_LABELS)
            .map(([k, label]) => {
              const cnt = bySrc[k] || 0;
              return (
                '<div class="rank-row"><span>' +
                label +
                '</span><strong>' +
                cnt.toLocaleString() +
                '</strong></div>'
              );
            })
            .join('');
        }

        const trPills = document.getElementById('translationPills');
        if (d.translations) {
          const originRows = d.translationByOrigin
            ? ['user', 'prewarm'].map((o) => {
                const st = d.translationByOrigin[o] || { count: 0, errors: 0, totalMs: 0 };
                const avg = st.count > 0 ? Math.round(st.totalMs / st.count) + ' ms' : '-';
                const errBadge = st.errors > 0 ? ' • <span class="status-err">' + st.errors + ' err</span>' : '';
                return (
                  '<div class="rank-row"><span>Origin: ' + o + '</span><strong>' +
                  st.count.toLocaleString() +
                  ' <span class="meta-status">(' + avg + errBadge + ')</span></strong></div>'
                );
              }).join('')
            : '';
          trPills.innerHTML = Object.entries(TRANSLATION_LABELS)
            .map(([k, label]) => {
              const st = d.translations[k] || { count: 0, errors: 0, totalMs: 0 };
              const avg = st.count > 0 ? Math.round(st.totalMs / st.count) + ' ms' : '-';
              const errBadge = st.errors > 0 ? ' • <span class="status-err">' + st.errors + ' err</span>' : '';
              return (
                '<div class="rank-row"><span>' +
                label +
                '</span><strong>' +
                st.count.toLocaleString() +
                ' <span class="meta-status">(' +
                avg +
                errBadge +
                ')</span></strong></div>'
              );
            })
            .join('') + originRows;
        }

        const pbPills = document.getElementById('playbackPills');
        const pbSummary = document.getElementById('playbackSummary');
        if (pbPills && d.playback) {
          const pb = d.playback;
          const totalFetches = (pb.subFetches || 0) + (pb.translateUserHits || 0) + (pb.dualUserHits || 0);
          const ratio = pb.searches > 0 ? ((totalFetches / pb.searches) * 100).toFixed(1) + '%' : '0%';
          if (pbSummary) pbSummary.textContent = ratio + ' fetch/search';
          pbPills.innerHTML = [
            ['Searches (/subtitles)', (pb.searches || 0).toLocaleString()],
            ['Sub fetches (/sub)', (pb.subFetches || 0).toLocaleString()],
            ['Translate hits (cache)', (pb.translateUserHits || 0).toLocaleString() + ' <span class="meta-status">(' + (pb.translateCacheHits || 0).toLocaleString() + ' hit)</span>'],
            ['Dual hits (cache)', (pb.dualUserHits || 0).toLocaleString() + ' <span class="meta-status">(' + (pb.dualCacheHits || 0).toLocaleString() + ' hit)</span>'],
            ['Prewarm translate / dual', (pb.prewarmTranslateStarted || 0).toLocaleString() + ' / ' + (pb.prewarmDualStarted || 0).toLocaleString()],
            ['Transcribe requests', (pb.transcribeRequests || 0).toLocaleString()]
          ].map(([label, val]) => '<div class="rank-row"><span>' + label + '</span><strong>' + val + '</strong></div>').join('');
        }

        const featPills = document.getElementById('featurePills');
        const featSummary = document.getElementById('featureSummary');
        if (featPills && d.features) {
          const f7 = d.features.active7d || {};
          const ft = d.features.total || {};
          if (featSummary) featSummary.textContent = (f7.uniqueConfigs || 0).toLocaleString() + ' / ' + (ft.uniqueConfigs || 0).toLocaleString() + ' cfg';
          const pair = (k) => (f7[k] || 0).toLocaleString() + ' <span class="meta-status">/ ' + (ft[k] || 0).toLocaleString() + '</span>';
          featPills.innerHTML = [
            ['Dual subs enabled', pair('dual')],
            ['Idiom annotations', pair('annotate')],
            ['AI fallback / always / off', (f7.aiFallback || 0) + ' / ' + (f7.aiAlways || 0) + ' / ' + (f7.aiOff || 0)],
            ['BYOK AI / OS / SubDL', (f7.hasByokAi || 0) + ' / ' + (f7.hasOsKey || 0) + ' / ' + (f7.hasSubdlKey || 0)],
            ['Proxy disabled', pair('proxyOff')],
            ['Users w/ sub / tr / dual', (f7.usersWithSubFetch || 0) + ' / ' + (f7.usersWithTranslate || 0) + ' / ' + (f7.usersWithDual || 0)],
            ['Real unique downloaders', d.downloaders ? ((d.downloaders.active24h?.unique || 0).toLocaleString() + ' <span class="meta-status">24h • ' + (d.downloaders.active7d?.unique || 0).toLocaleString() + ' 7d (' + (d.downloaders.active7d?.conversionPercent || 0) + '%)</span>') : pair('uniqueDownloaders')],
            ['Multi-dl / search-only (7d)', d.downloaders ? ((d.downloaders.active7d?.multiDownload || 0).toLocaleString() + ' / ' + (d.downloaders.active7d?.searchOnly || 0).toLocaleString()) : (f7.usersMultiDownload || 0) + ' / ' + (f7.usersSearchOnly || 0)]
          ].map(([label, val]) => '<div class="rank-row"><span>' + label + '</span><strong>' + val + '</strong></div>').join('');
        }

        const aiPills = document.getElementById('aiUsagePills');
        if (aiPills && d.aiUsage) {
          aiPills.innerHTML = Object.entries(AI_TASK_LABELS).map(([k, label]) => {
            const b = d.aiUsage[k] || { calls: 0, errors: 0, totalMs: 0, inputTokens: 0, outputTokens: 0, prewarmCalls: 0, userCalls: 0 };
            const avg = b.calls > 0 ? Math.round(b.totalMs / b.calls) + ' ms' : '-';
            const errBadge = b.errors > 0 ? ' • <span class="status-err">' + b.errors + ' err</span>' : '';
            const tokStr = (b.inputTokens || 0).toLocaleString() + '→' + (b.outputTokens || 0).toLocaleString() + ' tok';
            return (
              '<div class="rank-row"><span>' + label +
              ' <span class="meta-status">(' + (b.userCalls || 0) + 'u/' + (b.prewarmCalls || 0) + 'p)</span></span>' +
              '<strong>' + b.calls.toLocaleString() + ' <span class="meta-status">(' + avg + ', ' + tokStr + errBadge + ')</span></strong></div>'
            );
          }).join('');
        }

        const retPills = document.getElementById('retentionPills');
        if (retPills && d.retention) {
          const r = d.retention;
          const q = d.usageQuantiles || {};
          const dr = q.dailyRequests || { p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
          const pk = q.peakDailyRequests || { p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
          const lt = q.lifetimeRequests || { p50: 0, p90: 0, p95: 0, p99: 0, max: 0 };
          const fmtRet = (b) => b ? b.ratePercent + '% <span class="meta-status">(' + b.retained + '/' + b.eligible + ')</span>' : '-';
          const rows = [
            ['D1 retention', fmtRet(r.d1)],
            ['D7 retention', fmtRet(r.d7)],
            ['D30 retention', fmtRet(r.d30)],
            ['Today reqs p50/p95/max', dr.p50 + ' / ' + dr.p95 + ' / ' + dr.max + ' <span class="meta-status">(' + (q.activeTodayUsers || 0) + 'u)</span>'],
            ['Peak daily p50/p95/max', pk.p50 + ' / ' + pk.p95 + ' / ' + pk.max],
            ['Lifetime p50/p95/max', lt.p50 + ' / ' + lt.p95 + ' / ' + lt.max]
          ];
          (r.weeklyCohorts || []).slice(-4).reverse().forEach((c) => {
            rows.push([
              escapeHtml(c.week) + ' (' + c.users + 'u)',
              'D1 ' + (c.d1Eligible ? Math.round((c.d1Retained / c.d1Eligible) * 100) + '%' : '-') +
              ' <span class="meta-status">D7 ' + (c.d7Eligible ? Math.round((c.d7Retained / c.d7Eligible) * 100) + '%' : '-') + '</span>'
            ]);
          });
          retPills.innerHTML = rows.map(([label, val]) => '<div class="rank-row"><span>' + label + '</span><strong>' + val + '</strong></div>').join('');
        }

        const wyzieCard = document.getElementById('wyzieQuotaCard');
        const wyziePills = document.getElementById('wyzieQuotaPills');
        const wyzieBadge = document.getElementById('wyzieStatusBadge');
        if (wyzieCard && wyziePills && wyzieBadge) {
          const wq = d.wyzieQuota;
          if (wq && wq.configured) {
            wyzieCard.style.display = '';
            const st = String(wq.status || 'ok').toUpperCase();
            wyzieBadge.textContent = st;
            wyzieBadge.className =
              wq.status === 'ok'
                ? 'meta-status status-ok'
                : wq.status === 'low' || wq.status === 'cooldown'
                  ? 'meta-status status-warn'
                  : 'meta-status status-err';
            const totalBal =
              typeof wq.totalBalance === 'number' ? wq.totalBalance.toLocaleString() : 'syncing...';
            const rows = [
              '<div class="rank-row"><span>Total remaining</span><strong>' + totalBal + '</strong></div>',
              '<div class="rank-row"><span>Session billed / today</span><strong>' +
                (wq.billedRequestsSession || 0).toLocaleString() +
                ' / ' +
                (wq.totalDailyUsed || 0).toLocaleString() +
                '</strong></div>'
            ];
            (wq.keys || []).forEach((k) => {
              const role = k.held ? 'held' : k.depleted ? 'depleted' : k.active ? 'active' : 'standby';
              const balStr = typeof k.balance === 'number' ? k.balance.toLocaleString() : '-';
              const roleClass = k.held || k.depleted ? 'status-err' : k.active ? 'status-ok' : 'meta-status';
              const safeMasked = String(k.maskedKey || '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
              rows.push(
                '<div class="rank-row"><span class="mono">#' +
                  k.slot +
                  ' ' +
                  safeMasked +
                  ' <span class="' +
                  roleClass +
                  '">(' +
                  role +
                  ')</span></span><strong>' +
                  balStr +
                  '</strong></div>'
              );
            });
            wyziePills.innerHTML = rows.join('');
          } else {
            wyzieCard.style.display = 'none';
          }
        }

        const provPills = document.getElementById('providerPills');
        if (d.providers) {
          provPills.innerHTML = Object.entries(PROVIDER_LABELS)
            .filter(([k]) => k !== 'wyzie' || (d.wyzieQuota && d.wyzieQuota.configured) || (d.providers.wyzie && d.providers.wyzie.requests > 0))
            .map(([k, label]) => {
              const st = d.providers[k] || { requests: 0, errors: 0, resultsReturned: 0, totalMs: 0 };
              const avg = st.requests > 0 ? Math.round(st.totalMs / st.requests) + ' ms' : '-';
              const providerLatency = (d.latencyDistributions && d.latencyDistributions.providers[k]) || {};
              const p95 = providerLatency.sampleCount > 0 ? providerLatency.p95Ms + ' ms p95' : '- p95';
              const errBadge = st.errors > 0 ? ' • <span class="status-err">' + st.errors + ' err</span>' : '';
              return (
                '<div class="rank-row"><span>' +
                label +
                '</span><strong>' +
                st.requests.toLocaleString() +
                ' <span class="meta-status">(' +
                avg +
                ', ' + p95 +
                errBadge +
                ')</span></strong></div>'
              );
            })
            .join('');
        }

        const searchExperimentPills = document.getElementById('searchExperimentPills');
        if (searchExperimentPills) {
          const experimentStats = (d.latencyDistributions && d.latencyDistributions.searchExperiment) || {};
          const outcomes = (d.latencyDistributions && d.latencyDistributions.searchExperimentOutcomes) || {};
          searchExperimentPills.innerHTML = ['control', 'budget'].map((arm) => {
            const stat = experimentStats[arm] || { sampleCount: 0, p50Ms: 0, p95Ms: 0 };
            const outcome = outcomes[arm] || { emptyResponses: 0, subtitlesReturned: 0 };
            return '<div class="rank-row"><span>' + arm + '</span><strong>' +
              stat.sampleCount.toLocaleString() +
              ' <span class="meta-status">(' + stat.p50Ms + ' ms p50, ' + stat.p95Ms + ' ms p95; ' +
              outcome.emptyResponses.toLocaleString() + ' empty, ' + outcome.subtitlesReturned.toLocaleString() + ' subtitles)</span></strong></div>';
          }).join('');
        }

        const langPills = document.getElementById('langPills');
        langPills.innerHTML = d.topLanguages.length
          ? d.topLanguages.map((x) => '<div class="rank-row"><span>' + escapeHtml(x.lang.toUpperCase()) + '</span><strong>' + x.count.toLocaleString() + '</strong></div>').join('')
          : '<span class="meta-status">No subtitle requests yet</span>';

        const playedLangPills = document.getElementById('playedLangPills');
        if (playedLangPills) {
          const played = d.playedLanguages || [];
          playedLangPills.innerHTML = played.length
            ? played.map((x) => '<div class="rank-row"><span>' + escapeHtml(x.lang.toUpperCase()) + '</span><strong>' + x.count.toLocaleString() + '</strong></div>').join('')
            : '<span class="meta-status">No served subtitles yet</span>';
        }

        const langCoveragePills = document.getElementById('langCoveragePills');
        if (langCoveragePills) {
          const cov = (d.languageCoverage || []).slice(0, 12);
          langCoveragePills.innerHTML = cov.length
            ? cov.map((x) => {
                const cls = x.emptyRatePercent >= 50 ? 'status-err' : x.emptyRatePercent >= 20 ? 'status-warn' : 'status-ok';
                return '<div class="rank-row"><span>' + escapeHtml(x.lang.toUpperCase()) +
                  '</span><strong><span class="' + cls + '">' + x.emptyRatePercent + '%</span> <span class="meta-status">(' +
                  x.providerEmpty + '/' + x.queries + ', ' + x.aiOffered + ' AI)</span></strong></div>';
              }).join('')
            : '<span class="meta-status">No language queries yet</span>';
        }

        const countryPills = document.getElementById('countryPills');
        countryPills.innerHTML = d.users.topCountries.length
          ? d.users.topCountries.map((x) => '<div class="rank-row"><span>' + x.country + '</span><strong>' + x.count.toLocaleString() + '</strong></div>').join('')
          : '<span class="meta-status">No visitors yet</span>';

        const mediaPills = document.getElementById('mediaPills');
        mediaPills.innerHTML = d.topMedia.length
          ? d.topMedia.map((x) => '<div class="rank-row"><a href="https://www.imdb.com/title/' + x.imdbId + '/" target="_blank" rel="noopener">' + x.imdbId + ' (' + x.type + ')</a><strong>' + x.count.toLocaleString() + '</strong></div>').join('')
          : '<span class="meta-status">No titles queried yet</span>';

        lastSnapshot = d;
        renderEventsTable(d);
      } catch (e) {
        if (ind) ind.textContent = 'Offline • retrying';
      }
    }

    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
}
