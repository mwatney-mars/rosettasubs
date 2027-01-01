import { AddonConfig } from '../types';
import { LANGUAGES } from '../languages';

export function renderConfigurePage(config: AddonConfig, baseUrl: string): string {
  const initialConfigJson = JSON.stringify(config).replace(/</g, '\\u003c');
  const languagesJson = JSON.stringify(LANGUAGES).replace(/</g, '\\u003c');
  const supportUrl =
    process.env.SUPPORT_URL || 'https://github.com/sponsors/mwatney-mars';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="icon" type="image/svg+xml" href="/logo.svg" />
  <title>RosettaSubs — Stremio Subtitles Configuration</title>
  <style>
    :root {
      --bg-deep: #0f0f10;
      --bg: #141415;
      --card: #19191b;
      --raised: #232325;
      --hairline: rgba(237, 237, 237, 0.08);
      --hairline-strong: rgba(237, 237, 237, 0.16);
      --text: #ededed;
      --text-secondary: #a1a1a6;
      --muted: #85858b;
      --accent: #e5a93c;
      --positive: #4cc38a;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding: 0 24px 64px;
      font-size: 14px;
      line-height: 20px;
      font-weight: 400;
      -webkit-font-smoothing: antialiased;
    }

    .shell {
      max-width: 1120px;
      margin: 0 auto;
    }

    /* Top Bar */
    .topbar {
      min-height: 64px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding: 12px 0;
      border-bottom: 1px solid var(--hairline);
      margin-bottom: 48px;
    }

    .brand {
      display: inline-flex;
      align-items: center;
      gap: 12px;
      color: var(--text);
      text-decoration: none;
    }

    .brand img {
      width: 28px;
      height: 28px;
      border-radius: 6px;
      display: block;
    }

    .brand-name {
      font-size: 16px;
      line-height: 16px;
      font-weight: 500;
      color: var(--text);
    }

    .topbar-meta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
    }

    .topbar-version {
      white-space: nowrap;
    }

    .topbar-link {
      color: var(--text-secondary);
      text-decoration: none;
      font-family: Inter, -apple-system, sans-serif;
      font-size: 13px;
      transition: color 150ms var(--ease);
    }

    .topbar-link:hover {
      color: var(--text);
    }

    .topbar-star-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 28px;
      padding: 0 10px;
      border-radius: 6px;
      background: rgba(229, 169, 60, 0.1);
      border: 1px solid rgba(229, 169, 60, 0.3);
      color: var(--accent);
      text-decoration: none;
      font-family: Inter, -apple-system, sans-serif;
      font-size: 12px;
      font-weight: 500;
      transition: background-color 150ms var(--ease), border-color 150ms var(--ease);
    }

    .topbar-star-pill:hover {
      background: rgba(229, 169, 60, 0.18);
      border-color: var(--accent);
    }

    select.ui-lang-select {
      height: 28px;
      padding: 0 8px;
      border-radius: 6px;
      background: var(--card);
      border: 1px solid var(--hairline);
      color: var(--text-secondary);
      font-family: Inter, -apple-system, sans-serif;
      font-size: 12px;
      width: auto;
      cursor: pointer;
    }

    select.ui-lang-select:hover {
      border-color: var(--hairline-strong);
      color: var(--text);
    }

    /* Split Hero */
    header.hero {
      display: grid;
      grid-template-columns: 1fr 1.15fr;
      gap: 48px;
      align-items: center;
      margin-bottom: 64px;
    }

    @media (max-width: 860px) {
      header.hero {
        grid-template-columns: 1fr;
        gap: 32px;
        margin-bottom: 48px;
      }
    }

    .hero-copy h1 {
      margin: 0 0 16px;
      font-size: 40px;
      line-height: 44px;
      font-weight: 500;
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .hero-copy p.subtitle {
      margin: 0 0 24px;
      max-width: 480px;
      font-size: 16px;
      line-height: 24px;
      color: var(--text-secondary);
    }

    .hero-specs {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
    }

    .hero-spec-item {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .spec-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
    }

    /* Cinema Subtitle Bench Preview (The Moment) */
    .cinema-stage {
      background: var(--bg-deep);
      border: 1px solid var(--hairline);
      border-radius: 16px;
      padding: 16px;
    }

    .cinema-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 4px 12px;
      margin-bottom: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .cinema-screen {
      position: relative;
      height: 208px;
      border-radius: 8px;
      background:
        linear-gradient(180deg, rgba(15, 15, 16, 0.2) 0%, rgba(15, 15, 16, 0.92) 100%),
        repeating-linear-gradient(90deg, #18181b 0px, #18181b 1px, #131315 1px, #131315 24px);
      border: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
      align-items: center;
      padding: 24px;
      text-align: center;
    }

    .cinema-scene-meta {
      position: absolute;
      top: 16px;
      left: 16px;
      right: 16px;
      display: flex;
      justify-content: space-between;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .cinema-cue-box {
      background: rgba(15, 15, 16, 0.88);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      padding: 12px 20px;
      max-width: 100%;
    }

    .cinema-line-primary {
      font-size: 16px;
      line-height: 24px;
      font-weight: 500;
      color: var(--text);
    }

    .cinema-line-note {
      color: var(--accent);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      margin-left: 8px;
      font-weight: 400;
    }

    .cinema-line-secondary {
      margin-top: 4px;
      font-size: 14px;
      line-height: 20px;
      color: var(--accent);
    }

    /* Main 2-Column Layout */
    .workspace {
      display: grid;
      grid-template-columns: 1fr 360px;
      gap: 24px;
      align-items: start;
    }

    @media (max-width: 920px) {
      .workspace {
        grid-template-columns: 1fr;
      }
    }

    .steps-col {
      display: flex;
      flex-direction: column;
      gap: 20px;
      min-width: 0;
    }

    /* Section Cards */
    .card {
      background: var(--card);
      border: 1px solid var(--hairline);
      border-radius: 16px;
      padding: 24px;
      min-width: 0;
      transition: border-color 150ms var(--ease);
    }

    .card-header {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 16px;
      flex-wrap: wrap;
    }

    .step-title {
      display: flex;
      align-items: baseline;
      gap: 12px;
      margin: 0 0 4px;
      font-size: 16px;
      line-height: 24px;
      font-weight: 500;
      color: var(--text);
    }

    .step-num {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      font-weight: 400;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    .card p.hint {
      margin: 0;
      color: var(--text-secondary);
      font-size: 13px;
      line-height: 20px;
    }

    .badge-count {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }

    /* Language Selector */
    .selected-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 16px;
    }

    .chip {
      display: inline-flex;
      align-items: center;
      height: 28px;
      gap: 8px;
      padding: 0 10px;
      border-radius: 6px;
      background: var(--raised);
      border: 1px solid var(--hairline);
      color: var(--text);
      font-size: 13px;
      line-height: 20px;
    }

    .chip button {
      background: none;
      border: none;
      color: var(--muted);
      cursor: pointer;
      padding: 0;
      font-size: 14px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      transition: color 120ms var(--ease);
    }

    .chip button:hover {
      color: var(--text);
    }

    .lang-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(188px, 1fr));
      gap: 8px;
      max-height: 296px;
      overflow-y: auto;
      padding-right: 4px;
      scrollbar-width: thin;
      scrollbar-color: var(--raised) transparent;
    }

    .pill {
      display: flex;
      align-items: center;
      justify-content: space-between;
      height: 36px;
      gap: 8px;
      padding: 0 12px;
      background: var(--bg);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
      line-height: 20px;
      color: var(--text-secondary);
      user-select: none;
      transition: background-color 120ms var(--ease), border-color 120ms var(--ease), color 120ms var(--ease);
    }

    .pill:hover {
      border-color: var(--hairline-strong);
      color: var(--text);
    }

    .pill.active {
      background: var(--raised);
      border-color: var(--hairline-strong);
      color: var(--text);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }

    .pill-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .pill input[type="checkbox"] {
      accent-color: var(--accent);
      width: 14px;
      height: 14px;
      margin: 0;
      cursor: pointer;
      flex-shrink: 0;
    }

    .pill-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 400;
    }

    .pill.active .pill-name {
      font-weight: 500;
    }

    .pill-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
      flex-shrink: 0;
    }

    /* Provider Cards */
    .provider-stack {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .provider-card {
      background: var(--bg);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      padding: 16px;
      transition: border-color 150ms var(--ease), background-color 150ms var(--ease);
    }

    .provider-card.active {
      background: var(--raised);
      border-color: var(--hairline-strong);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }

    .provider-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }

    .provider-label {
      display: flex;
      align-items: center;
      gap: 10px;
      cursor: pointer;
      font-weight: 500;
      font-size: 14px;
      line-height: 20px;
      color: var(--text);
    }

    .provider-label input[type="checkbox"] {
      accent-color: var(--accent);
      width: 16px;
      height: 16px;
      margin: 0;
      cursor: pointer;
    }

    .tag {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      color: var(--muted);
    }

    .tag-free {
      color: var(--positive);
    }

    .ext-link {
      font-size: 13px;
      line-height: 20px;
      color: var(--text-secondary);
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      transition: color 120ms var(--ease);
    }

    .ext-link:hover {
      color: var(--text);
    }

    .provider-desc {
      margin: 8px 0 0;
      color: var(--text-secondary);
      font-size: 13px;
      line-height: 20px;
    }

    .provider-key-row {
      margin-top: 12px;
      position: relative;
      display: flex;
      align-items: center;
    }

    /* Form Controls */
    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
      margin-top: 16px;
    }

    @media (max-width: 640px) {
      .field-grid {
        grid-template-columns: 1fr;
      }
    }

    label.field {
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 13px;
      line-height: 20px;
      font-weight: 400;
      color: var(--text-secondary);
    }

    .field-label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .input-with-toggle {
      position: relative;
      display: flex;
      align-items: center;
      width: 100%;
    }

    input[type="text"],
    input[type="password"],
    select {
      width: 100%;
      height: 36px;
      background: var(--bg-deep);
      border: 1px solid var(--hairline);
      color: var(--text);
      padding: 0 12px;
      border-radius: 8px;
      font-family: inherit;
      font-size: 13px;
      line-height: 20px;
      outline: none;
      transition: border-color 120ms var(--ease);
    }

    .input-with-toggle input {
      padding-right: 56px;
    }

    input[type="text"]:focus,
    input[type="password"]:focus,
    select:focus {
      border-color: var(--accent);
    }

    .eye-btn {
      position: absolute;
      right: 6px;
      height: 24px;
      background: var(--raised);
      border: 1px solid var(--hairline);
      color: var(--text-secondary);
      border-radius: 4px;
      padding: 0 8px;
      font-size: 12px;
      line-height: 16px;
      font-weight: 400;
      cursor: pointer;
      transition: color 120ms var(--ease);
    }

    .eye-btn:hover {
      color: var(--text);
    }

    .ai-details {
      transition: opacity 150ms var(--ease);
    }

    .ai-details.disabled {
      opacity: 0.4;
    }

    .byok-drawer {
      margin-top: 16px;
      border: 1px solid var(--hairline);
      border-radius: 8px;
      background: var(--bg);
      transition: opacity 150ms var(--ease), border-color 150ms var(--ease);
    }

    .byok-drawer.disabled {
      opacity: 0.4;
    }

    .byok-summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 14px;
      font-size: 13px;
      line-height: 20px;
      font-weight: 500;
      color: var(--text-secondary);
      user-select: none;
    }

    .byok-summary::-webkit-details-marker {
      display: none;
    }

    .byok-summary::after {
      content: '+';
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 14px;
      color: var(--muted);
      flex-shrink: 0;
    }

    .byok-drawer[open] .byok-summary::after {
      content: '−';
      color: var(--accent);
    }

    .byok-summary:hover {
      color: var(--text);
    }

    .byok-body {
      padding: 0 14px 14px;
      border-top: 1px solid var(--hairline);
    }

    /* Switch rows */
    .switch-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }

    @media (max-width: 640px) {
      .switch-grid {
        grid-template-columns: 1fr;
      }
    }

    .switch-card {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 16px;
      background: var(--bg);
      border: 1px solid var(--hairline);
      border-radius: 8px;
      cursor: pointer;
      transition: border-color 120ms var(--ease), background-color 120ms var(--ease);
    }

    .switch-card:hover {
      border-color: var(--hairline-strong);
    }

    .switch-card input[type="checkbox"] {
      accent-color: var(--accent);
      width: 16px;
      height: 16px;
      margin: 2px 0 0;
      cursor: pointer;
      flex-shrink: 0;
    }

    .switch-title {
      font-size: 14px;
      line-height: 20px;
      font-weight: 500;
      color: var(--text);
      margin-bottom: 4px;
    }

    .switch-sub {
      font-size: 13px;
      line-height: 20px;
      color: var(--text-secondary);
    }

    /* Sticky Install Panel */
    .install-card {
      position: sticky;
      top: 24px;
      background: var(--card);
      border: 1px solid var(--hairline-strong);
    }

    .summary-bar {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px 0;
      border-top: 1px solid var(--hairline);
      border-bottom: 1px solid var(--hairline);
      margin-bottom: 16px;
    }

    .summary-item {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      font-size: 13px;
      line-height: 20px;
      color: var(--text-secondary);
      flex-wrap: wrap;
    }

    .summary-item strong {
      color: var(--text);
      font-weight: 500;
      text-align: right;
      word-break: break-word;
    }

    .url-box {
      background: var(--bg-deep);
      border: 1px solid var(--hairline);
      padding: 12px;
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      line-height: 16px;
      word-break: break-all;
      color: var(--text-secondary);
      margin-bottom: 16px;
      max-height: 72px;
      overflow-y: auto;
    }

    .actions {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 44px;
      gap: 8px;
      padding: 0 16px;
      border-radius: 8px;
      font-weight: 500;
      font-size: 14px;
      line-height: 20px;
      text-decoration: none;
      cursor: pointer;
      border: 1px solid transparent;
      transition: background-color 120ms var(--ease), border-color 120ms var(--ease), transform 120ms var(--ease);
    }

    .btn:active {
      transform: scale(0.98);
    }

    .btn-primary {
      background: var(--text);
      color: var(--bg);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.25);
    }

    .btn-primary:hover {
      background: #ffffff;
    }

    .btn-secondary {
      height: 36px;
      background: var(--raised);
      border-color: var(--hairline);
      color: var(--text);
      font-size: 13px;
    }

    .btn-secondary:hover {
      border-color: var(--hairline-strong);
    }

    .star-callout {
      display: none;
      flex-direction: column;
      gap: 10px;
      margin-top: 14px;
      padding: 14px;
      border-radius: 8px;
      background: rgba(229, 169, 60, 0.07);
      border: 1px solid rgba(229, 169, 60, 0.35);
      animation: starReveal 220ms var(--ease);
    }

    .star-callout.visible {
      display: flex;
    }

    @keyframes starReveal {
      from {
        opacity: 0;
        transform: translateY(-4px);
      }
      to {
        opacity: 1;
        transform: translateY(0);
      }
    }

    .star-callout-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      line-height: 18px;
      font-weight: 500;
      color: var(--text);
    }

    .star-callout-title span.check-dot {
      color: var(--positive);
      font-weight: 600;
    }

    .star-callout-desc {
      margin: 0;
      font-size: 12px;
      line-height: 18px;
      color: var(--text-secondary);
    }

    .btn-star {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 38px;
      gap: 6px;
      padding: 0 14px;
      border-radius: 7px;
      background: var(--accent);
      color: #0f0f10;
      font-weight: 600;
      font-size: 13px;
      text-decoration: none;
      transition: filter 120ms var(--ease), transform 120ms var(--ease);
    }

    .btn-star:hover {
      filter: brightness(1.08);
    }

    .star-sub-links {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: var(--muted);
    }

    .star-sub-links a {
      color: var(--muted);
      text-decoration: none;
    }

    .star-sub-links a:hover {
      color: var(--text);
    }

    .pre-install-star {
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      color: var(--muted);
    }

    .pre-install-star a {
      color: var(--accent);
      text-decoration: none;
      font-weight: 500;
    }

    .pre-install-star a:hover {
      text-decoration: underline;
    }

    .coffee-footer {
      margin-top: 48px;
      padding-top: 24px;
      border-top: 1px solid var(--hairline);
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 16px;
      color: var(--muted);
      font-size: 13px;
      line-height: 20px;
    }

    .coffee-btn {
      display: inline-flex;
      align-items: center;
      height: 32px;
      gap: 8px;
      padding: 0 12px;
      border-radius: 6px;
      background: var(--card);
      border: 1px solid var(--hairline);
      color: var(--text-secondary);
      font-weight: 400;
      font-size: 13px;
      text-decoration: none;
      transition: border-color 120ms var(--ease), color 120ms var(--ease);
    }

    .card-error {
      border-color: rgba(248, 113, 113, 0.8);
      box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.16);
      animation: requiredPulse 360ms var(--ease);
    }

    @keyframes requiredPulse {
      0% { transform: translateX(0); }
      25% { transform: translateX(-4px); }
      55% { transform: translateX(4px); }
      100% { transform: translateX(0); }
    }

    .validation-banner {
      display: none;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 12px;
      padding: 12px 14px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(248, 113, 113, 0.55);
      color: #fecaca;
      font-size: 13px;
      line-height: 19px;
    }

    .validation-banner.visible {
      display: flex;
    }

    .validation-banner strong {
      color: #ffffff;
      font-weight: 600;
    }

    .validation-banner ul {
      margin: 0;
      padding-left: 18px;
    }

    .validation-jump {
      align-self: flex-start;
      background: none;
      border: none;
      padding: 0;
      color: #fca5a5;
      font: inherit;
      font-weight: 500;
      text-decoration: underline;
      cursor: pointer;
    }

    .step-required-note {
      display: none;
      margin: 0 0 12px;
      padding: 8px 12px;
      border-radius: 8px;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(248, 113, 113, 0.45);
      color: #fecaca;
      font-size: 13px;
      line-height: 18px;
      font-weight: 500;
    }

    .step-required-note.visible {
      display: block;
    }

    .badge-count-error {
      background: rgba(239, 68, 68, 0.25);
      border: 1px solid rgba(248, 113, 113, 0.5);
      color: #fecaca;
      border-radius: 6px;
      padding: 2px 8px;
    }

    .coffee-btn:hover {
      border-color: var(--hairline-strong);
      color: var(--text);
    }

    @media (max-width: 920px) {
      .install-card {
        position: static;
      }
    }

    @media (max-width: 640px) {
      body {
        padding: 0 14px 48px;
      }

      .topbar {
        margin-bottom: 28px;
        gap: 10px;
      }

      .topbar-version {
        display: none;
      }

      .topbar-meta {
        gap: 8px;
        width: 100%;
        justify-content: space-between;
      }

      .topbar-star-pill {
        white-space: nowrap;
        font-size: 11px;
        padding: 0 8px;
      }

      header.hero {
        gap: 24px;
        margin-bottom: 32px;
      }

      .hero-copy h1 {
        font-size: 28px;
        line-height: 33px;
      }

      .hero-copy p.subtitle {
        font-size: 15px;
        line-height: 22px;
      }

      .cinema-stage {
        padding: 12px;
      }

      .cinema-screen {
        height: 176px;
        padding: 14px;
      }

      .cinema-scene-meta {
        top: 10px;
        left: 12px;
        right: 12px;
        font-size: 11px;
        gap: 8px;
        flex-wrap: wrap;
      }

      .cinema-cue-box {
        padding: 10px 14px;
      }

      .card {
        padding: 16px;
        border-radius: 14px;
      }

      .lang-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 6px;
        max-height: 320px;
      }

      .pill {
        height: 40px;
        padding: 0 9px;
        font-size: 12px;
      }

      .pill-code {
        display: none;
      }

      input[type="text"],
      input[type="password"],
      select {
        font-size: 16px;
        height: 40px;
      }

      select.ui-lang-select {
        height: 34px;
        font-size: 16px;
      }

      .star-sub-links,
      .pre-install-star {
        flex-wrap: wrap;
        gap: 6px 12px;
      }
    }
  </style>
</head>
<body>
  <div class="shell">
    <nav class="topbar">
      <div class="hero-title-row brand">
        <img class="hero-logo" src="/logo.svg" alt="RosettaSubs Logo" width="28" height="28" />
        <span class="brand-name">RosettaSubs</span>
      </div>
      <div class="topbar-meta">
        <span class="topbar-version">org.stremio.rosettasubs • v1.3.0</span>
        <select id="uiLangSelect" class="ui-lang-select" aria-label="Interface language">
          <option value="en">EN</option>
          <option value="es">ES</option>
          <option value="pt">PT</option>
          <option value="fr">FR</option>
          <option value="de">DE</option>
          <option value="it">IT</option>
          <option value="ro">RO</option>
          <option value="tr">TR</option>
          <option value="ru">RU</option>
          <option value="ar">AR</option>
          <option value="id">ID</option>
          <option value="pl">PL</option>
        </select>
        <a class="topbar-star-pill" href="/go/star?src=topbar" target="_blank" rel="noopener noreferrer nofollow" data-i18n="topbarStar">★ Star on Stremio Addons</a>
        <a class="topbar-link" href="${supportUrl}" target="_blank" rel="noopener noreferrer" data-i18n="sponsor">Sponsor</a>
      </div>
    </nav>

    <header class="hero">
      <div class="hero-copy">
        <h1 data-i18n="heroTitle">Subtitles for every release, in one track or two</h1>
        <p class="subtitle" data-i18n="heroSubtitle">Subtitles in 30+ languages from OpenSubtitles, SubDL, and Wyzie — with automatic ad &amp; credit cleaning, QA fallback checks, smart sync learning, geo-defaults, dual-language immersion, and instant AI translation for Stremio, Nuvio &amp; Streamlah</p>
        <div class="hero-specs">
          <span class="hero-spec-item"><span class="spec-dot"></span><span data-i18n="specHash">MovieHash sync &amp; smart learning</span></span>
          <span class="hero-spec-item" data-i18n="specQa">QA checks &amp; auto-fallback</span>
          <span class="hero-spec-item" data-i18n="specClean">Ad &amp; credit cleaning</span>
          <span class="hero-spec-item" data-i18n="specUtf8">UTF-8 SubRip normalization</span>
          <span class="hero-spec-item" data-i18n="specDual">Dual-language cue alignment</span>
        </div>
      </div>

      <div class="cinema-stage" aria-label="Subtitle cue preview">
        <div class="cinema-bar">
          <span id="previewTrackLabel">JA + EN • Dual track</span>
          <span>00:42:18,400 --&gt; 00:42:21,150</span>
        </div>
        <div class="cinema-screen">
          <div class="cinema-scene-meta">
            <span>23.976 fps • UTF-8 SRT</span>
            <span id="previewModeBadge">Dual immersion</span>
          </div>
          <div class="cinema-cue-box">
            <div class="cinema-line-primary">
              <span id="previewPrimaryText">目が覚めたか、ネオ</span>
            </div>
            <div id="previewSecondaryText" class="cinema-line-secondary">Wake up, Neo</div>
          </div>
        </div>
      </div>
    </header>

    <div class="workspace">
      <div class="steps-col">
        <!-- STEP 1: LANGUAGES -->
        <div id="langCard" class="card">
          <div class="card-header">
            <div>
              <h2 class="step-title"><span class="step-num">01</span> <span data-i18n="step1Title">Subtitle languages</span></h2>
              <p class="hint" data-i18n="step1Hint">Select the languages to list in Stremio's player menu</p>
            </div>
            <span id="langCountBadge" class="badge-count">0 selected</span>
          </div>

          <p id="langRequiredNote" class="step-required-note" role="alert">Required: pick at least 1 subtitle language before installing.</p>
          <div id="selectedChips" class="selected-chips"></div>
          <div id="langGrid" class="lang-grid"></div>
        </div>

        <!-- STEP 2: PROVIDERS -->
        <div id="providersCard" class="card">
          <div class="card-header">
            <div>
              <h2 class="step-title"><span class="step-num">02</span> <span data-i18n="step2Title">Subtitle sources</span></h2>
              <p class="hint" data-i18n="step2Hint">Queried in parallel and ranked by video hash and release group</p>
            </div>
          </div>

          <p id="providersRequiredNote" class="step-required-note" role="alert">Required: enable at least 1 subtitle source before installing.</p>

          <div class="provider-stack">
            <div id="cardWyzie" class="provider-card">
              <div class="provider-top">
                <label class="provider-label">
                  <input type="checkbox" id="provWyzie" />
                  <span>Wyzie &amp; Stremio OpenSubtitles v3</span>
                </label>
                <span class="tag tag-free" data-i18n="noKeyRequired">No key required</span>
              </div>
              <p class="provider-desc" data-i18n="wyzieDesc">Zero-config lookup across Wyzie archives and Stremio's OpenSubtitles v3 mirror</p>
            </div>

            <div id="cardOs" class="provider-card">
              <div class="provider-top">
                <label class="provider-label">
                  <input type="checkbox" id="provOs" />
                  <span>OpenSubtitles REST API v1</span>
                </label>
                <span class="tag tag-free" data-i18n="noKeyRequired">No key required</span>
              </div>
              <p class="provider-desc" data-i18n="osDesc">Direct OpenSubtitles.com REST queries with exact video hash matching</p>
            </div>

            <div id="cardSubdl" class="provider-card">
              <div class="provider-top">
                <label class="provider-label">
                  <input type="checkbox" id="provSubdl" />
                  <span>SubDL API</span>
                </label>
                <span class="tag tag-free" data-i18n="noKeyRequired">No key required</span>
              </div>
              <p class="provider-desc" data-i18n="subdlDesc">Movie and TV season pack archive with automatic ZIP episode extraction</p>
            </div>
          </div>

          <details id="providerKeysDrawer" class="byok-drawer">
            <summary class="byok-summary" id="providerKeysSummary" data-i18n="advancedApiKeys">Advanced: personal API keys (optional)</summary>
            <div class="byok-body">
              <div class="field-grid">
                <label class="field">
                  <span class="field-label-row">
                    <span>OpenSubtitles API key</span>
                    <a class="ext-link" href="https://www.opensubtitles.com/en/consumers" target="_blank" rel="noopener noreferrer" data-i18n="getKey">Get key &nearr;</a>
                  </span>
                  <div class="input-with-toggle">
                    <input type="password" id="osKey" placeholder="OpenSubtitles API key" autocomplete="off" />
                    <button type="button" class="eye-btn" data-target="osKey">Show</button>
                  </div>
                </label>
                <label class="field">
                  <span class="field-label-row">
                    <span>SubDL API key</span>
                    <a class="ext-link" href="https://subdl.com/panel/api" target="_blank" rel="noopener noreferrer" data-i18n="getKey">Get key &nearr;</a>
                  </span>
                  <div class="input-with-toggle">
                    <input type="password" id="subdlKey" placeholder="SubDL API key" autocomplete="off" />
                    <button type="button" class="eye-btn" data-target="subdlKey">Show</button>
                  </div>
                </label>
              </div>
            </div>
          </details>
        </div>

        <!-- STEP 3: MULTIMODAL AI -->
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="step-title"><span class="step-num">03</span> <span data-i18n="step3Title">AI translation fallback</span></h2>
              <p class="hint" data-i18n="step3Hint">Instant built-in translation works out of the box — no API key needed</p>
            </div>
            <span class="tag tag-free" data-i18n="noKeyRequired">No key required</span>
          </div>

          <label class="field">
            <span data-i18n="aiTriggerLabel">Translation trigger</span>
            <select id="aiMode">
              <option value="fallback" data-i18n="aiModeFallback">Fallback only when native subtitles are missing</option>
              <option value="always" data-i18n="aiModeAlways">Always include an AI-translated track</option>
              <option value="off" data-i18n="aiModeOff">Off</option>
            </select>
          </label>
        </div>

        <!-- STEP 4: PLAYBACK & FORMATTING -->
        <div id="dualCard" class="card">
          <div class="card-header">
            <div>
              <h2 class="step-title"><span class="step-num">04</span> <span data-i18n="step4Title">Formatting &amp; immersion</span></h2>
              <p class="hint" data-i18n="step4Hint">Encoding normalization, hearing-impaired filtering, and dual-language cue stacking</p>
            </div>
          </div>

          <div class="switch-grid">
            <label class="switch-card">
              <input type="checkbox" id="proxySubtitles" />
              <div>
                <div class="switch-title" data-i18n="normTitle">Normalize to UTF-8 SRT</div>
                <div class="switch-sub" data-i18n="normSub">Converts legacy encodings and VTT, ASS, or ZIP archives into UTF-8 SubRip</div>
              </div>
            </label>

            <label class="switch-card">
              <input type="checkbox" id="includeHi" />
              <div>
                <div class="switch-title" data-i18n="hiTitle">Include hearing impaired</div>
                <div class="switch-sub" data-i18n="hiSub">Keep tracks with sound descriptions and speaker labels</div>
              </div>
            </label>

            <label class="switch-card">
              <input type="checkbox" id="removeAds" />
              <div>
                <div class="switch-title" data-i18n="cleanAdsTitle">Remove ads &amp; credits</div>
                <div class="switch-sub" data-i18n="cleanAdsSub">Strips subtitle site ads, social promos, and translation-team credits</div>
              </div>
            </label>

            <label class="switch-card">
              <input type="checkbox" id="dualSubtitles" />
              <div>
                <div class="switch-title" data-i18n="dualTitle">Dual-language immersion</div>
                <div class="switch-sub" data-i18n="dualSub">Stacks target language on top with your reference language below</div>
              </div>
            </label>
          </div>

          <div id="dualDetails" class="field-grid ai-details">
            <label class="field">
              <span data-i18n="refLangLabel">Reference language (bottom line)</span>
              <select id="dualSubtitlesNativeLang"></select>
            </label>
          </div>
          <p id="dualSameLangNote" class="step-required-note" role="alert" data-i18n="missingDualSameLang">Dual Subtitles needs 2 different languages — change the reference language or add another language in Step 01.</p>
        </div>
      </div>

      <!-- STEP 5: INSTALL -->
      <div class="card install-card">
        <div class="card-header" style="margin-bottom:12px;">
          <div>
            <h2 class="step-title"><span class="step-num">05</span> <span data-i18n="step5Title">Install add-on</span></h2>
            <p class="hint" data-i18n="step5Hint">Stateless manifest URL encoded with your settings</p>
          </div>
        </div>

        <div id="summaryBar" class="summary-bar"></div>
        <div id="manifestUrlBox" class="url-box"></div>

        <div id="installValidationError" class="validation-banner" role="alert" aria-live="assertive"></div>

        <div class="actions">
          <a id="installBtn" class="btn btn-primary" href="#">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="5 3 19 12 5 21 5 3"></polygon>
            </svg>
            <span data-i18n="installStremio">Install in Stremio</span>
          </a>
          <a id="webInstallBtn" class="btn btn-secondary" href="#" target="_blank" rel="noopener noreferrer" data-i18n="openStremioWeb">Open in Stremio Web</a>
          <a id="nuvioInstallBtn" class="btn btn-secondary" href="#" data-i18n="installNuvio">Install in Nuvio</a>
          <button id="copyBtn" class="btn btn-secondary" type="button" data-i18n="copyManifest">Copy manifest URL</button>
          <p class="hint" style="margin:6px 0 0;font-size:12px;line-height:17px;color:var(--muted);" data-i18n="compatNote">Also works with Nuvio, Streamlah &amp; other Stremio-compatible apps — paste the manifest URL.</p>
        </div>

        <div id="preInstallStarRow" class="pre-install-star">
          <span data-i18n="listedOnAddons">Listed on Stremio Addons</span>
          <a href="/go/star?src=pre" target="_blank" rel="noopener noreferrer nofollow" data-i18n="giveStar">★ Give it a star &nearr;</a>
        </div>

        <div id="starCalloutCard" class="star-callout" role="status" aria-live="polite">
          <div class="star-callout-title">
            <span class="check-dot">✓</span>
            <span id="starCalloutHeadline" data-i18n="readyHeadline">Add-on ready in Stremio!</span>
          </div>
          <p class="star-callout-desc" data-i18n="starCalloutDesc">Help other Stremio users find RosettaSubs — it takes 2 seconds to star it on the community directory:</p>
          <a id="starCalloutBtn" class="btn-star" href="/go/star?src=post" target="_blank" rel="noopener noreferrer nofollow">
            <span data-i18n="starPostBtn">★ Star RosettaSubs on Stremio Addons</span>
          </a>
          <div class="star-sub-links">
            <span data-i18n="freeOpenSource">Free &amp; open-source</span>
            <a href="/go/star?src=github" target="_blank" rel="noopener noreferrer nofollow" data-i18n="starGithub">★ Star on GitHub &nearr;</a>
          </div>
        </div>
      </div>
    </div>

    <footer class="coffee-footer">
      <span data-i18n="footerTagline">RosettaSubs • Open-source Stremio subtitle add-on</span>
      <a class="coffee-btn" href="${supportUrl}" target="_blank" rel="noopener noreferrer">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 8h1a4 4 0 1 1 0 8h-1"></path>
          <path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"></path>
        </svg>
        <span data-i18n="supportDev">Support development</span>
      </a>
    </footer>
  </div>

  <script>
    const INITIAL_CONFIG = ${initialConfigJson};
    const LANGUAGES = ${languagesJson};
    const BASE_URL = ${JSON.stringify(baseUrl.replace(/\/+$/, '')).replace(/</g, '\\u003c')} || window.location.origin;

    const UI_TRANSLATIONS = {
      en: {
        topbarStar: '★ Star on Stremio Addons',
        sponsor: 'Sponsor',
        heroTitle: 'Subtitles for every release, in one track or two',
        heroSubtitle: 'Subtitles in 30+ languages from OpenSubtitles, SubDL, and Wyzie — with automatic ad & credit cleaning, QA fallback checks, smart sync learning, geo-defaults, dual-language immersion, and instant AI translation for Stremio, Nuvio & Streamlah',
        specHash: 'MovieHash sync & smart learning',
        specQa: 'QA checks & auto-fallback',
        specClean: 'Ad & credit cleaning',
        specUtf8: 'UTF-8 SubRip normalization',
        specDual: 'Dual-language cue alignment',
        step1Title: 'Subtitle languages',
        step1Hint: "Select the languages to list in Stremio's player menu",
        step2Title: 'Subtitle sources',
        step2Hint: 'Queried in parallel and ranked by video hash and release group',
        noKeyRequired: 'No key required',
        wyzieDesc: "Zero-config lookup across Wyzie archives and Stremio's OpenSubtitles v3 mirror",
        optionalKey: 'Optional key',
        getKey: 'Get key ↗',
        osDesc: 'Direct OpenSubtitles.com REST queries with exact video hash matching',
        subdlDesc: 'Movie and TV season pack archive with automatic ZIP episode extraction',
        step3Title: 'AI translation fallback',
        step3Hint: 'Instant built-in translation works out of the box — no API key needed',
        advancedByokToggle: 'Optional: Bring Your Own AI Key (B2/C1 idiom notes & rate-limit backup)',
        aiTriggerLabel: 'Translation trigger',
        aiModeFallback: 'Fallback only when native subtitles are missing',
        aiModeAlways: 'Always include an AI-translated track',
        aiModeOff: 'Off',
        aiProviderLabel: 'AI provider (optional upgrade)',
        aiKeyLabel: 'Provider API key (optional)',
        aiKeyPlaceholder: 'Optional — leave blank for built-in translation',
        modelOverrideLabel: 'Model override',
        step4Title: 'Formatting & immersion',
        step4Hint: 'Encoding normalization, hearing-impaired filtering, and dual-language cue stacking',
        normTitle: 'Normalize to UTF-8 SRT',
        normSub: 'Converts legacy encodings and VTT, ASS, or ZIP archives into UTF-8 SubRip',
        hiTitle: 'Include hearing impaired',
        hiSub: 'Keep tracks with sound descriptions and speaker labels',
        dualTitle: 'Dual-language immersion',
        dualSub: 'Stacks target language on top with your reference language below',
        idiomTitle: 'Inline B2/C1 idiom notes',
        idiomSub: 'Appends brief bracketed meanings for non-literal slang on dual tracks',
        refLangLabel: 'Reference language (bottom line)',
        step5Title: 'Install add-on',
        step5Hint: 'Stateless manifest URL encoded with your settings',
        installStremio: 'Install in Stremio',
        openStremioWeb: 'Open in Stremio Web',
        copyManifest: 'Copy manifest URL',
        listedOnAddons: 'Listed on Stremio Addons',
        giveStar: '★ Give it a star ↗',
        readyHeadline: 'Add-on ready in Stremio!',
        returningHeadline: 'Enjoying RosettaSubs?',
        starCalloutDesc: 'Help other Stremio users find RosettaSubs — it takes 2 seconds to star it on the community directory:',
        starPostBtn: '★ Star RosettaSubs on Stremio Addons',
        freeOpenSource: 'Free & open-source',
        starGithub: '★ Star on GitHub ↗',
        footerTagline: 'RosettaSubs • Open-source Stremio subtitle add-on',
        supportDev: 'Support development',
        selected: 'selected',
        show: 'Show',
        hide: 'Hide',
        copied: 'Copied',
        getGeminiKey: 'Get Gemini key ↗',
        getOpenAiKey: 'Get OpenAI key ↗',
        dualTrack: 'Dual track',
        singleTrack: 'Single track',
        dualImmersion: 'Dual immersion',
        standardSrt: 'Standard SRT',
        summaryLanguages: 'Languages',
        summarySources: 'Sources',
        summaryActive: 'active',
        summaryAiFallback: 'AI fallback',
        summaryBuiltIn: 'Built-in',
        summaryDualRef: 'Dual reference',
        openingStremio: 'Opening Stremio — enjoy RosettaSubs!',
        openedStremioWeb: 'Opened in Stremio Web — enjoy RosettaSubs!',
        manifestCopied: 'Manifest URL copied — enjoy RosettaSubs!',
        installNuvio: 'Install in Nuvio',
        openingNuvio: 'Opening Nuvio — enjoy RosettaSubs!',
        compatNote: 'Also works with Nuvio, Streamlah & other Stremio-compatible apps — paste the manifest URL.',
        advancedApiKeys: 'Advanced: personal API keys (optional)',
        selectLangHint: 'Select at least 1 subtitle language below',
        missingTitle: 'Missing required settings before installing:',
        missingLang: 'Step 01 — Select at least 1 subtitle language',
        missingProvider: 'Step 02 — Enable at least 1 subtitle source',
        goToLangs: 'Go to languages (Step 01)',
        goToProviders: 'Go to sources (Step 02)',
        missingDualSameLang: 'Step 04 — Dual Subtitles needs 2 different languages (change reference language or add another in Step 01)',
        goToDual: 'Go to Dual Subtitles (Step 04)',
        requiredZero: 'Required (min. 1)',
        cleanAdsTitle: 'Remove ads & credits',
        cleanAdsSub: 'Strips subtitle site ads, social promos, and translation-team credits'
      },
      es: {
        topbarStar: '★ Valorar en Stremio Addons',
        sponsor: 'Apoyar',
        heroTitle: 'Subtítulos para cada versión, en una o dos pistas',
        heroSubtitle: 'Subtítulos en más de 30 idiomas desde OpenSubtitles, SubDL y Wyzie — con limpieza automática de anuncios y créditos, respaldo QA, aprendizaje de sincronía, idiomas automáticos por país, pistas bilingües y traducción IA para Stremio, Nuvio y Streamlah',
        specHash: 'MovieHash y aprendizaje inteligente',
        specQa: 'Verificación QA y respaldo automático',
        specClean: 'Limpieza de anuncios y créditos',
        specUtf8: 'Normalización UTF-8 SubRip',
        specDual: 'Alineación bilingüe',
        step1Title: 'Idiomas de subtítulos',
        step1Hint: 'Selecciona los idiomas que aparecerán en el reproductor de Stremio',
        step2Title: 'Fuentes de subtítulos',
        step2Hint: 'Consultadas en paralelo y ordenadas por hash de video y grupo de lanzamiento',
        noKeyRequired: 'Sin clave requerida',
        wyzieDesc: 'Búsqueda sin configuración en archivos Wyzie y el espejo OpenSubtitles v3 de Stremio',
        optionalKey: 'Clave opcional',
        getKey: 'Obtener clave ↗',
        osDesc: 'Consultas REST directas a OpenSubtitles.com con coincidencia exacta de hash',
        subdlDesc: 'Archivo de películas y paquetes de temporadas de TV con extracción automática ZIP',
        step3Title: 'Traducción IA de respaldo',
        step3Hint: 'La traducción integrada instantánea funciona sin clave — no necesitas API key',
        advancedByokToggle: 'Opcional: usa tu propia clave IA (notas de modismos B2/C1 y respaldo)',
        aiTriggerLabel: 'Activación de traducción',
        aiModeFallback: 'Respaldo solo cuando faltan subtítulos nativos',
        aiModeAlways: 'Incluir siempre una pista traducida con IA',
        aiModeOff: 'Desactivado',
        aiProviderLabel: 'Proveedor IA (mejora opcional)',
        aiKeyLabel: 'Clave API del proveedor (opcional)',
        aiKeyPlaceholder: 'Opcional — déjalo vacío para traducción integrada',
        modelOverrideLabel: 'Modelo personalizado',
        step4Title: 'Formato e inmersión',
        step4Hint: 'Normalización de codificación, filtro para sordos y subtítulos bilingües',
        normTitle: 'Normalizar a UTF-8 SRT',
        normSub: 'Convierte codificaciones antiguas y archivos VTT, ASS o ZIP a UTF-8 SubRip',
        hiTitle: 'Incluir subtítulos descriptivos (HI)',
        hiSub: 'Mantiene pistas con descripciones de sonido y etiquetas de hablantes',
        dualTitle: 'Inmersión bilingüe',
        dualSub: 'Muestra el idioma objetivo arriba y tu idioma de referencia abajo',
        idiomTitle: 'Notas de modismos B2/C1 en línea',
        idiomSub: 'Añade breves significados entre corchetes para jerga en pistas bilingües',
        refLangLabel: 'Idioma de referencia (línea inferior)',
        step5Title: 'Instalar complemento',
        step5Hint: 'URL de manifiesto codificada con tus ajustes',
        installStremio: 'Instalar en Stremio',
        openStremioWeb: 'Abrir en Stremio Web',
        copyManifest: 'Copiar URL del manifiesto',
        listedOnAddons: 'Listado en Stremio Addons',
        giveStar: '★ Dale una estrella ↗',
        readyHeadline: '¡Complemento listo en Stremio!',
        returningHeadline: '¿Te gusta RosettaSubs?',
        starCalloutDesc: 'Ayuda a otros usuarios de Stremio a encontrar RosettaSubs — solo toma 2 segundos darle una estrella en el directorio:',
        starPostBtn: '★ Dar estrella a RosettaSubs en Stremio Addons',
        freeOpenSource: 'Gratis y de código abierto',
        starGithub: '★ Estrella en GitHub ↗',
        footerTagline: 'RosettaSubs • Complemento de subtítulos de código abierto para Stremio',
        supportDev: 'Apoyar el desarrollo',
        selected: 'seleccionados',
        show: 'Mostrar',
        hide: 'Ocultar',
        copied: 'Copiado',
        getGeminiKey: 'Obtener clave Gemini ↗',
        getOpenAiKey: 'Obtener clave OpenAI ↗',
        dualTrack: 'Pista dual',
        singleTrack: 'Pista única',
        dualImmersion: 'Inmersión dual',
        standardSrt: 'SRT estándar',
        summaryLanguages: 'Idiomas',
        summarySources: 'Fuentes',
        summaryActive: 'activas',
        summaryAiFallback: 'Respaldo IA',
        summaryBuiltIn: 'Integrado',
        summaryDualRef: 'Referencia dual',
        openingStremio: 'Abriendo Stremio — ¡disfruta RosettaSubs!',
        openedStremioWeb: 'Abierto en Stremio Web — ¡disfruta RosettaSubs!',
        manifestCopied: 'URL copiada — ¡disfruta RosettaSubs!',
        installNuvio: 'Instalar en Nuvio',
        openingNuvio: 'Abriendo Nuvio — ¡disfruta RosettaSubs!',
        compatNote: 'También funciona en Nuvio, Streamlah y otras apps compatibles con Stremio — pega la URL del manifiesto.',
        advancedApiKeys: 'Avanzado: claves API personales (opcional)',
        selectLangHint: 'Selecciona al menos 1 idioma de subtítulos abajo',
        missingTitle: 'Faltan opciones obligatorias antes de instalar:',
        missingLang: 'Paso 01 — Selecciona al menos 1 idioma de subtítulos',
        missingProvider: 'Paso 02 — Activa al menos 1 fuente de subtítulos',
        goToLangs: 'Ir a idiomas (Paso 01)',
        goToProviders: 'Ir a fuentes (Paso 02)',
        missingDualSameLang: 'Paso 04 — Subtítulos dobles necesita 2 idiomas diferentes (cambia el idioma de referencia o agrega otro en el Paso 01)',
        goToDual: 'Ir a subtítulos dobles (Paso 04)',
        requiredZero: 'Obligatorio (mín. 1)',
        cleanAdsTitle: 'Eliminar anuncios y créditos',
        cleanAdsSub: 'Quita anuncios de sitios, promos sociales y créditos de equipos de traducción'
      },
      pt: {
        topbarStar: '★ Avaliar no Stremio Addons',
        sponsor: 'Apoiar',
        heroTitle: 'Legendas para cada lançamento, em uma ou duas faixas',
        heroSubtitle: 'Legendas em mais de 30 idiomas do OpenSubtitles, SubDL e Wyzie — com remoção automática de anúncios e créditos, verificação QA com fallback, aprendizado de sincronia, idiomas por país, faixas bilíngues e tradução IA para Stremio, Nuvio e Streamlah',
        specHash: 'MovieHash e aprendizado inteligente',
        specQa: 'QA e fallback automático',
        specClean: 'Remoção de anúncios e créditos',
        specUtf8: 'Normalização UTF-8 SubRip',
        specDual: 'Alinhamento bilíngue',
        step1Title: 'Idiomas das legendas',
        step1Hint: 'Selecione os idiomas para listar no menu do player do Stremio',
        step2Title: 'Fontes de legendas',
        step2Hint: 'Consultadas em paralelo e classificadas por hash de vídeo e release',
        noKeyRequired: 'Sem chave necessária',
        wyzieDesc: 'Busca zero-config nos arquivos Wyzie e no espelho OpenSubtitles v3 do Stremio',
        optionalKey: 'Chave opcional',
        getKey: 'Obter chave ↗',
        osDesc: 'Consultas REST diretas ao OpenSubtitles.com com correspondência exata de hash',
        subdlDesc: 'Arquivo de filmes e pacotes de temporadas de TV com extração automática ZIP',
        step3Title: 'Tradução IA de reserva',
        step3Hint: 'A tradução integrada instantânea funciona direto — sem precisar de chave API',
        advancedByokToggle: 'Opcional: usar sua própria chave IA (notas B2/C1 e reserva)',
        aiTriggerLabel: 'Gatilho de tradução',
        aiModeFallback: 'Apenas quando faltarem legendas nativas',
        aiModeAlways: 'Sempre incluir uma faixa traduzida por IA',
        aiModeOff: 'Desativado',
        aiProviderLabel: 'Provedor de IA (upgrade opcional)',
        aiKeyLabel: 'Chave de API do provedor (opcional)',
        aiKeyPlaceholder: 'Opcional — deixe em branco para tradução integrada',
        modelOverrideLabel: 'Substituir modelo',
        step4Title: 'Formatação e imersão',
        step4Hint: 'Normalização de codificação, filtro para deficientes auditivos e legendas duplas',
        normTitle: 'Normalizar para UTF-8 SRT',
        normSub: 'Converte codificações antigas e arquivos VTT, ASS ou ZIP em UTF-8 SubRip',
        hiTitle: 'Incluir deficiência auditiva (HI)',
        hiSub: 'Manter faixas com descrições sonoras e identificação de falantes',
        dualTitle: 'Imersão bilíngue',
        dualSub: 'Empilha o idioma de destino no topo com o idioma de referência abaixo',
        idiomTitle: 'Notas de expressões B2/C1 na linha',
        idiomSub: 'Adiciona significados curtos entre colchetes para gírias nas faixas duplas',
        refLangLabel: 'Idioma de referência (linha inferior)',
        step5Title: 'Instalar add-on',
        step5Hint: 'URL do manifesto codificada com suas configurações',
        installStremio: 'Instalar no Stremio',
        openStremioWeb: 'Abrir no Stremio Web',
        copyManifest: 'Copiar URL do manifesto',
        listedOnAddons: 'Listado no Stremio Addons',
        giveStar: '★ Dê uma estrela ↗',
        readyHeadline: 'Add-on pronto no Stremio!',
        returningHeadline: 'Curtindo o RosettaSubs?',
        starCalloutDesc: 'Ajude outros usuários do Stremio a encontrar o RosettaSubs — leva 2 segundos para dar uma estrela no diretório:',
        starPostBtn: '★ Dar estrela ao RosettaSubs no Stremio Addons',
        freeOpenSource: 'Gratuito e código aberto',
        starGithub: '★ Estrela no GitHub ↗',
        footerTagline: 'RosettaSubs • Add-on de legendas de código aberto para Stremio',
        supportDev: 'Apoiar o desenvolvimento',
        selected: 'selecionados',
        show: 'Mostrar',
        hide: 'Ocultar',
        copied: 'Copiado',
        getGeminiKey: 'Obter chave Gemini ↗',
        getOpenAiKey: 'Obter chave OpenAI ↗',
        dualTrack: 'Faixa dupla',
        singleTrack: 'Faixa única',
        dualImmersion: 'Imersão dupla',
        standardSrt: 'SRT padrão',
        summaryLanguages: 'Idiomas',
        summarySources: 'Fontes',
        summaryActive: 'ativas',
        summaryAiFallback: 'Reserva IA',
        summaryBuiltIn: 'Integrado',
        summaryDualRef: 'Referência dupla',
        openingStremio: 'Abrindo o Stremio — aproveite o RosettaSubs!',
        openedStremioWeb: 'Aberto no Stremio Web — aproveite o RosettaSubs!',
        manifestCopied: 'URL copiada — aproveite o RosettaSubs!',
        installNuvio: 'Instalar no Nuvio',
        openingNuvio: 'Abrindo o Nuvio — aproveite o RosettaSubs!',
        compatNote: 'Também funciona no Nuvio, Streamlah e outros apps compatíveis com Stremio — cole a URL do manifesto.',
        advancedApiKeys: 'Avançado: chaves API pessoais (opcional)',
        selectLangHint: 'Escolha pelo menos 1 idioma de legenda abaixo',
        missingTitle: 'Faltam opções obrigatórias para instalar:',
        missingLang: 'Passo 01 — Escolha pelo menos 1 idioma de legenda',
        missingProvider: 'Passo 02 — Ative pelo menos 1 fonte de legendas',
        goToLangs: 'Ir para idiomas (Passo 01)',
        goToProviders: 'Ir para fontes (Passo 02)',
        missingDualSameLang: 'Passo 04 — Legenda dupla precisa de 2 idiomas diferentes (mude o idioma de referência ou adicione outro no Passo 01)',
        goToDual: 'Ir para legenda dupla (Passo 04)',
        requiredZero: 'Obrigatório (mín. 1)',
        cleanAdsTitle: 'Remover anúncios e créditos',
        cleanAdsSub: 'Remove propagandas de sites, promos sociais e créditos de equipes de tradução'
      },
      fr: {
        topbarStar: '★ Noter sur Stremio Addons',
        sponsor: 'Soutenir',
        heroTitle: 'Des sous-titres pour chaque version, sur une ou deux pistes',
        heroSubtitle: 'Sous-titres dans plus de 30 langues via OpenSubtitles, SubDL et Wyzie — avec suppression auto des pubs et crédits, contrôle QA avec secours, apprentissage de synchro, langues par pays, pistes bilingues et traduction IA pour Stremio, Nuvio et Streamlah',
        specHash: 'MovieHash et apprentissage intelligent',
        specQa: 'Contrôle QA et secours auto',
        specClean: 'Suppression pubs & crédits',
        specUtf8: 'Normalisation UTF-8 SubRip',
        specDual: 'Alignement bilingue',
        step1Title: 'Langues des sous-titres',
        step1Hint: 'Sélectionnez les langues à afficher dans le lecteur Stremio',
        step2Title: 'Sources de sous-titres',
        step2Hint: 'Interrogées en parallèle et classées par hash vidéo et groupe de release',
        noKeyRequired: 'Aucune clé requise',
        wyzieDesc: 'Recherche sans configuration sur Wyzie et le miroir OpenSubtitles v3 de Stremio',
        optionalKey: 'Clé optionnelle',
        getKey: 'Obtenir une clé ↗',
        osDesc: 'Requêtes REST directes vers OpenSubtitles.com avec correspondance exacte du hash',
        subdlDesc: 'Archives de films et packs de saisons TV avec extraction ZIP automatique',
        step3Title: 'Traduction IA de secours',
        step3Hint: 'La traduction intégrée instantanée fonctionne immédiatement — aucune clé requise',
        advancedByokToggle: 'Optionnel : votre propre clé IA (notes B2/C1 et secours)',
        aiTriggerLabel: 'Déclenchement de la traduction',
        aiModeFallback: 'Secours uniquement si les sous-titres natifs manquent',
        aiModeAlways: 'Toujours inclure une piste traduite par IA',
        aiModeOff: 'Désactivé',
        aiProviderLabel: 'Fournisseur IA (optionnel)',
        aiKeyLabel: 'Clé API du fournisseur (optionnel)',
        aiKeyPlaceholder: 'Optionnel — laisser vide pour la traduction intégrée',
        modelOverrideLabel: 'Modèle personnalisé',
        step4Title: 'Formatage et immersion',
        step4Hint: 'Normalisation UTF-8, filtre malentendants et empilement bilingue',
        normTitle: 'Normaliser en UTF-8 SRT',
        normSub: 'Convertit les anciens encodages et archives VTT, ASS ou ZIP en UTF-8 SubRip',
        hiTitle: 'Inclure malentendants (HI)',
        hiSub: 'Conserver les pistes avec descriptions sonores et noms des locuteurs',
        dualTitle: 'Immersion bilingue',
        dualSub: 'Affiche la langue cible en haut et votre langue de référence en bas',
        idiomTitle: "Notes d'expressions B2/C1 en ligne",
        idiomSub: "Ajoute de brèves explications entre crochets pour l'argot sur les pistes doubles",
        refLangLabel: 'Langue de référence (ligne du bas)',
        step5Title: "Installer l'add-on",
        step5Hint: 'URL de manifeste encodée avec vos paramètres',
        installStremio: 'Installer dans Stremio',
        openStremioWeb: 'Ouvrir dans Stremio Web',
        copyManifest: "Copier l'URL du manifeste",
        listedOnAddons: 'Répertorié sur Stremio Addons',
        giveStar: '★ Donner une étoile ↗',
        readyHeadline: 'Add-on prêt dans Stremio !',
        returningHeadline: 'RosettaSubs vous est utile ?',
        starCalloutDesc: 'Aidez les autres utilisateurs de Stremio à découvrir RosettaSubs — cela prend 2 secondes de lui donner une étoile :',
        starPostBtn: '★ Donner une étoile à RosettaSubs sur Stremio Addons',
        freeOpenSource: 'Gratuit et open-source',
        starGithub: '★ Étoile sur GitHub ↗',
        footerTagline: 'RosettaSubs • Add-on de sous-titres open-source pour Stremio',
        supportDev: 'Soutenir le développement',
        selected: 'sélectionnés',
        show: 'Afficher',
        hide: 'Masquer',
        copied: 'Copié',
        getGeminiKey: 'Obtenir une clé Gemini ↗',
        getOpenAiKey: 'Obtenir une clé OpenAI ↗',
        dualTrack: 'Double piste',
        singleTrack: 'Piste unique',
        dualImmersion: 'Double immersion',
        standardSrt: 'SRT standard',
        summaryLanguages: 'Langues',
        summarySources: 'Sources',
        summaryActive: 'actives',
        summaryAiFallback: 'Secours IA',
        summaryBuiltIn: 'Intégré',
        summaryDualRef: 'Référence double',
        openingStremio: 'Ouverture de Stremio — profitez de RosettaSubs !',
        openedStremioWeb: 'Ouvert dans Stremio Web — profitez de RosettaSubs !',
        manifestCopied: 'URL copiée — profitez de RosettaSubs !',
        installNuvio: 'Installer dans Nuvio',
        openingNuvio: 'Ouverture de Nuvio — profitez de RosettaSubs !',
        compatNote: "Fonctionne aussi avec Nuvio, Streamlah et d'autres apps compatibles Stremio — collez l'URL du manifeste.",
        advancedApiKeys: 'Avancé : clés API personnelles (optionnel)',
        selectLangHint: 'Sélectionnez au moins 1 langue de sous-titres ci-dessous',
        missingTitle: 'Paramètres obligatoires manquants avant installation :',
        missingLang: 'Étape 01 — Sélectionnez au moins 1 langue de sous-titres',
        missingProvider: 'Étape 02 — Activez au moins 1 source de sous-titres',
        goToLangs: 'Aller aux langues (Étape 01)',
        goToProviders: 'Aller aux sources (Étape 02)',
        missingDualSameLang: 'Étape 04 — Les sous-titres doubles nécessitent 2 langues différentes (changez la langue de référence ou ajoutez-en une à l’Étape 01)',
        goToDual: 'Aller aux sous-titres doubles (Étape 04)',
        requiredZero: 'Obligatoire (min. 1)',
        cleanAdsTitle: 'Supprimer pubs et crédits',
        cleanAdsSub: 'Retire les pubs de sites, promos sociales et crédits des équipes de traduction'
      },
      de: {
        topbarStar: '★ Auf Stremio Addons bewerten',
        sponsor: 'Unterstützen',
        heroTitle: 'Untertitel für jedes Release, ein- oder zweisprachig',
        heroSubtitle: 'Untertitel in über 30 Sprachen von OpenSubtitles, SubDL und Wyzie — mit automatischer Werbe- & Credit-Bereinigung, QA-Fallback, Sync-Lernen, Länder-Standard, zweisprachigen Spuren und KI-Übersetzung für Stremio, Nuvio & Streamlah',
        specHash: 'MovieHash-Sync & Smart Learning',
        specQa: 'QA-Prüfung & Auto-Fallback',
        specClean: 'Werbung & Credits entfernen',
        specUtf8: 'UTF-8 SubRip-Normalisierung',
        specDual: 'Zweisprachige Synchronisation',
        step1Title: 'Untertitelsprachen',
        step1Hint: 'Wähle die Sprachen für das Stremio-Playermenü aus',
        step2Title: 'Untertitelquellen',
        step2Hint: 'Parallel abgefragt und nach Video-Hash und Release-Gruppe sortiert',
        noKeyRequired: 'Kein Schlüssel nötig',
        wyzieDesc: 'Sofortige Suche in Wyzie-Archiven und Stremios OpenSubtitles-v3-Mirror',
        optionalKey: 'Optionaler Schlüssel',
        getKey: 'Schlüssel holen ↗',
        osDesc: 'Direkte OpenSubtitles.com REST-Abfragen mit exaktem Video-Hash-Abgleich',
        subdlDesc: 'Film- und Serienstaffel-Archiv mit automatischem ZIP-Entpacken',
        step3Title: 'KI-Übersetzungs-Fallback',
        step3Hint: 'Sofortige integrierte Übersetzung funktioniert direkt — kein API-Schlüssel nötig',
        advancedByokToggle: 'Optional: eigenen KI-Schlüssel nutzen (B2/C1-Redewendungen & Backup)',
        aiTriggerLabel: 'Übersetzungs-Auslöser',
        aiModeFallback: 'Nur als Fallback, wenn Originaluntertitel fehlen',
        aiModeAlways: 'Immer eine KI-übersetzte Spur einschließen',
        aiModeOff: 'Aus',
        aiProviderLabel: 'KI-Anbieter (optionales Upgrade)',
        aiKeyLabel: 'Anbieter-API-Schlüssel (optional)',
        aiKeyPlaceholder: 'Optional — leer lassen für integrierte Übersetzung',
        modelOverrideLabel: 'Modell überschreiben',
        step4Title: 'Formatierung & Immersion',
        step4Hint: 'UTF-8-Normalisierung, Hörgeschädigten-Filter und zweisprachige Untertitel',
        normTitle: 'In UTF-8 SRT normalisieren',
        normSub: 'Konvertiert alte Zeichenkodierungen sowie VTT-, ASS- oder ZIP-Archive in UTF-8 SubRip',
        hiTitle: 'Hörgeschädigte (HI) einschließen',
        hiSub: 'Spuren mit Geräuschbeschreibungen und Sprechernamen behalten',
        dualTitle: 'Zweisprachige Immersion',
        dualSub: 'Zeigt die Zielsprache oben und deine Referenzsprache darunter an',
        idiomTitle: 'Inline B2/C1-Redewendungen',
        idiomSub: 'Fügt kurze Bedeutungen in Klammern für Slang bei zweisprachigen Spuren hinzu',
        refLangLabel: 'Referenzsprache (untere Zeile)',
        step5Title: 'Add-on installieren',
        step5Hint: 'Mit deinen Einstellungen kodierte Manifest-URL',
        installStremio: 'In Stremio installieren',
        openStremioWeb: 'In Stremio Web öffnen',
        copyManifest: 'Manifest-URL kopieren',
        listedOnAddons: 'Gelistet auf Stremio Addons',
        giveStar: '★ Gib einen Stern ↗',
        readyHeadline: 'Add-on bereit in Stremio!',
        returningHeadline: 'Gefällt dir RosettaSubs?',
        starCalloutDesc: 'Hilf anderen Stremio-Nutzern, RosettaSubs zu finden — es dauert nur 2 Sekunden, einen Stern im Verzeichnis zu vergeben:',
        starPostBtn: '★ RosettaSubs auf Stremio Addons bewerten',
        freeOpenSource: 'Kostenlos & Open Source',
        starGithub: '★ Stern auf GitHub ↗',
        footerTagline: 'RosettaSubs • Open-Source-Untertitel-Add-on für Stremio',
        supportDev: 'Entwicklung unterstützen',
        selected: 'ausgewählt',
        show: 'Anzeigen',
        hide: 'Verbergen',
        copied: 'Kopiert',
        getGeminiKey: 'Gemini-Schlüssel holen ↗',
        getOpenAiKey: 'OpenAI-Schlüssel holen ↗',
        dualTrack: 'Doppelspur',
        singleTrack: 'Einzelspur',
        dualImmersion: 'Doppel-Immersion',
        standardSrt: 'Standard-SRT',
        summaryLanguages: 'Sprachen',
        summarySources: 'Quellen',
        summaryActive: 'aktiv',
        summaryAiFallback: 'KI-Fallback',
        summaryBuiltIn: 'Integriert',
        summaryDualRef: 'Doppel-Referenz',
        openingStremio: 'Stremio wird geöffnet — viel Spaß mit RosettaSubs!',
        openedStremioWeb: 'In Stremio Web geöffnet — viel Spaß mit RosettaSubs!',
        manifestCopied: 'Manifest-URL kopiert — viel Spaß mit RosettaSubs!',
        installNuvio: 'In Nuvio installieren',
        openingNuvio: 'Nuvio wird geöffnet — viel Spaß mit RosettaSubs!',
        compatNote: 'Funktioniert auch mit Nuvio, Streamlah und anderen Stremio-kompatiblen Apps — einfach die Manifest-URL einfügen.',
        advancedApiKeys: 'Erweitert: eigene API-Schlüssel (optional)',
        selectLangHint: 'Wähle unten mindestens 1 Untertitelsprache aus',
        missingTitle: 'Pflichteinstellungen fehlen vor der Installation:',
        missingLang: 'Schritt 01 — Mindestens 1 Untertitelsprache auswählen',
        missingProvider: 'Schritt 02 — Mindestens 1 Untertitelquelle aktivieren',
        goToLangs: 'Zu den Sprachen (Schritt 01)',
        goToProviders: 'Zu den Quellen (Schritt 02)',
        missingDualSameLang: 'Schritt 04 — Dual-Untertitel benötigen 2 verschiedene Sprachen (Referenzsprache ändern oder in Schritt 01 eine weitere hinzufügen)',
        goToDual: 'Zu Dual-Untertiteln (Schritt 04)',
        requiredZero: 'Erforderlich (mind. 1)',
        cleanAdsTitle: 'Werbung & Credits entfernen',
        cleanAdsSub: 'Entfernt Seitenwerbung, Social-Promos und Credits von Übersetzungsteams'
      },
      it: {
        topbarStar: '★ Vota su Stremio Addons',
        sponsor: 'Supporta',
        heroTitle: 'Sottotitoli per ogni release, su una o due tracce',
        heroSubtitle: 'Sottotitoli in oltre 30 lingue da OpenSubtitles, SubDL e Wyzie — con rimozione automatica di annunci e crediti, controllo QA con fallback, apprendimento sincronia, lingue per paese, tracce bilingui e traduzione IA per Stremio, Nuvio e Streamlah',
        specHash: 'MovieHash e apprendimento sync',
        specQa: 'Controllo QA e fallback auto',
        specClean: 'Rimozione annunci e crediti',
        specUtf8: 'Normalizzazione UTF-8 SubRip',
        specDual: 'Allineamento bilingue',
        step1Title: 'Lingue dei sottotitoli',
        step1Hint: 'Seleziona le lingue da mostrare nel lettore di Stremio',
        step2Title: 'Fonti dei sottotitoli',
        step2Hint: 'Interrogate in parallelo e ordinate per hash video e gruppo di rilascio',
        noKeyRequired: 'Nessuna chiave richiesta',
        wyzieDesc: 'Ricerca senza configurazione negli archivi Wyzie e nel mirror OpenSubtitles v3 di Stremio',
        optionalKey: 'Chiave opzionale',
        getKey: 'Ottieni chiave ↗',
        osDesc: 'Query REST dirette a OpenSubtitles.com con corrispondenza esatta hash',
        subdlDesc: 'Archivio film e pacchetti stagioni TV con estrazione automatica ZIP',
        step3Title: 'Traduzione IA di riserva',
        step3Hint: 'La traduzione integrata istantanea funziona subito — nessuna chiave API richiesta',
        advancedByokToggle: 'Opzionale: usa la tua chiave IA (note idiomatiche B2/C1 e backup)',
        aiTriggerLabel: 'Attivazione traduzione',
        aiModeFallback: 'Solo quando mancano i sottotitoli nativi',
        aiModeAlways: 'Includi sempre una traccia tradotta con IA',
        aiModeOff: 'Disattivato',
        aiProviderLabel: 'Provider IA (opzionale)',
        aiKeyLabel: 'Chiave API del provider (opzionale)',
        aiKeyPlaceholder: 'Opzionale — lascia vuoto per la traduzione integrata',
        modelOverrideLabel: 'Modello personalizzato',
        step4Title: 'Formattazione e immersione',
        step4Hint: 'Normalizzazione codifica, filtro non udenti e sottotitoli bilingui',
        normTitle: 'Normalizza in UTF-8 SRT',
        normSub: 'Converte vecchie codifiche e archivi VTT, ASS o ZIP in UTF-8 SubRip',
        hiTitle: 'Includi non udenti (HI)',
        hiSub: 'Mantieni tracce con descrizioni sonore ed etichette dei parlanti',
        dualTitle: 'Immersione bilingue',
        dualSub: 'Mostra la lingua di destinazione sopra e la tua lingua di riferimento sotto',
        idiomTitle: 'Note idiomatiche B2/C1 in linea',
        idiomSub: 'Aggiunge brevi significati tra parentesi per lo slang nelle tracce doppie',
        refLangLabel: 'Lingua di riferimento (riga inferiore)',
        step5Title: 'Installa add-on',
        step5Hint: 'URL del manifesto codificato con le tue impostazioni',
        installStremio: 'Installa in Stremio',
        openStremioWeb: 'Apri in Stremio Web',
        copyManifest: 'Copia URL manifesto',
        listedOnAddons: 'Presente su Stremio Addons',
        giveStar: '★ Lascia una stella ↗',
        readyHeadline: 'Add-on pronto in Stremio!',
        returningHeadline: 'Ti piace RosettaSubs?',
        starCalloutDesc: 'Aiuta altri utenti Stremio a trovare RosettaSubs — bastano 2 secondi per lasciare una stella nella directory:',
        starPostBtn: '★ Dai una stella a RosettaSubs su Stremio Addons',
        freeOpenSource: 'Gratuito e open-source',
        starGithub: '★ Stella su GitHub ↗',
        footerTagline: 'RosettaSubs • Add-on sottotitoli open-source per Stremio',
        supportDev: 'Supporta lo sviluppo',
        selected: 'selezionati',
        show: 'Mostra',
        hide: 'Nascondi',
        copied: 'Copiato',
        getGeminiKey: 'Ottieni chiave Gemini ↗',
        getOpenAiKey: 'Ottieni chiave OpenAI ↗',
        dualTrack: 'Doppia traccia',
        singleTrack: 'Traccia singola',
        dualImmersion: 'Doppia immersione',
        standardSrt: 'SRT standard',
        summaryLanguages: 'Lingue',
        summarySources: 'Fonti',
        summaryActive: 'attive',
        summaryAiFallback: 'Riserva IA',
        summaryBuiltIn: 'Integrato',
        summaryDualRef: 'Riferimento doppio',
        openingStremio: 'Apertura di Stremio — buon divertimento con RosettaSubs!',
        openedStremioWeb: 'Aperto in Stremio Web — buon divertimento con RosettaSubs!',
        manifestCopied: 'URL copiato — buon divertimento con RosettaSubs!',
        installNuvio: 'Installa in Nuvio',
        openingNuvio: 'Apertura di Nuvio — buon divertimento con RosettaSubs!',
        compatNote: "Funziona anche con Nuvio, Streamlah e altre app compatibili con Stremio — incolla l'URL del manifesto.",
        advancedApiKeys: 'Avanzate: chiavi API personali (opzionale)',
        selectLangHint: 'Seleziona almeno 1 lingua dei sottotitoli qui sotto',
        missingTitle: "Impostazioni obbligatorie mancanti prima dell'installazione:",
        missingLang: 'Passaggio 01 — Seleziona almeno 1 lingua dei sottotitoli',
        missingProvider: 'Passaggio 02 — Attiva almeno 1 fonte di sottotitoli',
        goToLangs: 'Vai alle lingue (Passaggio 01)',
        goToProviders: 'Vai alle fonti (Passaggio 02)',
        missingDualSameLang: 'Passaggio 04 — I doppi sottotitoli richiedono 2 lingue diverse (cambia la lingua di riferimento o aggiungine un’altra nel Passaggio 01)',
        goToDual: 'Vai ai doppi sottotitoli (Passaggio 04)',
        requiredZero: 'Obbligatorio (min. 1)',
        cleanAdsTitle: 'Rimuovi pubblicità e crediti',
        cleanAdsSub: 'Elimina annunci dei siti, promo social e crediti dei team di traduzione'
      },
      ro: {
        topbarStar: '★ Evaluează pe Stremio Addons',
        sponsor: 'Susține',
        heroTitle: 'Subtitrări pentru fiecare versiune, pe una sau două piste',
        heroSubtitle: 'Subtitrări în peste 30 de limbi din OpenSubtitles, SubDL și Wyzie — cu eliminare automată a reclamelor și creditelor, verificare QA cu fallback, învățare sincronizare, limbi după țară, piste bilingve și traducere AI pentru Stremio, Nuvio și Streamlah',
        specHash: 'MovieHash și învățare inteligentă',
        specQa: 'Verificare QA și fallback auto',
        specClean: 'Eliminare reclame și credite',
        specUtf8: 'Normalizare UTF-8 SubRip',
        specDual: 'Aliniere bilingvă',
        step1Title: 'Limbi subtitrări',
        step1Hint: 'Selectează limbile afișate în playerul Stremio',
        step2Title: 'Surse de subtitrări',
        step2Hint: 'Interogate în paralel și clasificate după hash video și grup de lansare',
        noKeyRequired: 'Fără cheie necesară',
        wyzieDesc: 'Căutare fără configurare în arhivele Wyzie și oglinda OpenSubtitles v3 Stremio',
        optionalKey: 'Cheie opțională',
        getKey: 'Obține cheie ↗',
        osDesc: 'Interogări REST directe către OpenSubtitles.com cu potrivire exactă hash',
        subdlDesc: 'Arhivă de filme și pachete de sezoane TV cu extragere automată ZIP',
        step3Title: 'Traducere AI de rezervă',
        step3Hint: 'Traducerea integrată instantanee funcționează direct — fără cheie API',
        advancedByokToggle: 'Opțional: folosește propria cheie AI (note B2/C1 și rezervă)',
        aiTriggerLabel: 'Declanșator traducere',
        aiModeFallback: 'Doar când lipsesc subtitrările native',
        aiModeAlways: 'Include întotdeauna o pistă tradusă cu AI',
        aiModeOff: 'Oprit',
        aiProviderLabel: 'Furnizor AI (opțional)',
        aiKeyLabel: 'Cheie API furnizor (opțional)',
        aiKeyPlaceholder: 'Opțional — lasă gol pentru traducerea integrată',
        modelOverrideLabel: 'Model personalizat',
        step4Title: 'Formatare și imersiune',
        step4Hint: 'Normalizare codificare, filtru pentru deficiențe de auz și subtitrări bilingve',
        normTitle: 'Normalizează în UTF-8 SRT',
        normSub: 'Convertește codificările vechi și arhivele VTT, ASS sau ZIP în UTF-8 SubRip',
        hiTitle: 'Include deficiențe de auz (HI)',
        hiSub: 'Păstrează pistele cu descrieri sonore și etichete de vorbitor',
        dualTitle: 'Imersiune bilingvă',
        dualSub: 'Afișează limba țintă sus și limba ta de referință jos',
        idiomTitle: 'Note de expresii B2/C1 în linie',
        idiomSub: 'Adaugă explicații scurte între paranteze pentru argou pe pistele duble',
        refLangLabel: 'Limba de referință (linia de jos)',
        step5Title: 'Instalează add-on',
        step5Hint: 'URL de manifest codificat cu setările tale',
        installStremio: 'Instalează în Stremio',
        openStremioWeb: 'Deschide în Stremio Web',
        copyManifest: 'Copiază URL-ul manifestului',
        listedOnAddons: 'Listat pe Stremio Addons',
        giveStar: '★ Oferă o stea ↗',
        readyHeadline: 'Add-on pregătit în Stremio!',
        returningHeadline: 'Îți place RosettaSubs?',
        starCalloutDesc: 'Ajută alți utilizatori Stremio să găsească RosettaSubs — durează 2 secunde să îi oferi o stea în director:',
        starPostBtn: '★ Oferă o stea lui RosettaSubs pe Stremio Addons',
        freeOpenSource: 'Gratuit și open-source',
        starGithub: '★ Stea pe GitHub ↗',
        footerTagline: 'RosettaSubs • Add-on open-source de subtitrări pentru Stremio',
        supportDev: 'Susține dezvoltarea',
        selected: 'selectate',
        show: 'Arată',
        hide: 'Ascunde',
        copied: 'Copiat',
        getGeminiKey: 'Obține cheie Gemini ↗',
        getOpenAiKey: 'Obține cheie OpenAI ↗',
        dualTrack: 'Pistă dublă',
        singleTrack: 'Pistă unică',
        dualImmersion: 'Imersiune dublă',
        standardSrt: 'SRT standard',
        summaryLanguages: 'Limbi',
        summarySources: 'Surse',
        summaryActive: 'active',
        summaryAiFallback: 'Rezervă AI',
        summaryBuiltIn: 'Integrat',
        summaryDualRef: 'Referință dublă',
        openingStremio: 'Se deschide Stremio — vizionare plăcută cu RosettaSubs!',
        openedStremioWeb: 'Deschis în Stremio Web — vizionare plăcută cu RosettaSubs!',
        manifestCopied: 'URL copiat — vizionare plăcută cu RosettaSubs!',
        installNuvio: 'Instalează în Nuvio',
        openingNuvio: 'Se deschide Nuvio — vizionare plăcută cu RosettaSubs!',
        compatNote: 'Funcționează și cu Nuvio, Streamlah și alte aplicații compatibile cu Stremio — lipește URL-ul manifestului.',
        advancedApiKeys: 'Avansat: chei API personale (opțional)',
        selectLangHint: 'Selectează cel puțin 1 limbă pentru subtitrări mai jos',
        missingTitle: 'Lipsesc setări obligatorii înainte de instalare:',
        missingLang: 'Pasul 01 — Selectează cel puțin 1 limbă pentru subtitrări',
        missingProvider: 'Pasul 02 — Activează cel puțin 1 sursă de subtitrări',
        goToLangs: 'Mergi la limbi (Pasul 01)',
        goToProviders: 'Mergi la surse (Pasul 02)',
        missingDualSameLang: 'Pasul 04 — Subtitrările duble necesită 2 limbi diferite (schimbă limba de referință sau adaugă alta la Pasul 01)',
        goToDual: 'Mergi la subtitrări duble (Pasul 04)',
        requiredZero: 'Obligatoriu (min. 1)',
        cleanAdsTitle: 'Elimină reclame și credite',
        cleanAdsSub: 'Elimină reclamele site-urilor, promoțiile sociale și creditele echipelor de traducere'
      },
      tr: {
        topbarStar: "★ Stremio Addons'ta Yıldızla",
        sponsor: 'Destekle',
        heroTitle: 'Her sürüm için tek veya çift satırlı altyazılar',
        heroSubtitle: 'OpenSubtitles, SubDL ve Wyzie üzerinden 30+ dilde altyazı — otomatik reklam ve jenerik temizleme, QA yedek kontrolü, akıllı senkron öğrenme, ülkeye göre dil, çift dilli altyazı ve anında YZ çevirisiyle (Stremio, Nuvio & Streamlah)',
        specHash: 'MovieHash ve akıllı öğrenme',
        specQa: 'QA kontrolü ve otomatik yedek',
        specClean: 'Reklam ve jenerik temizleme',
        specUtf8: 'UTF-8 SubRip dönüştürme',
        specDual: 'Çift dilli hizalama',
        step1Title: 'Altyazı dilleri',
        step1Hint: 'Stremio oynatıcı menüsünde listelenecek dilleri seçin',
        step2Title: 'Altyazı kaynakları',
        step2Hint: 'Paralel sorgulanır ve video hash ile sürüm grubuna göre sıralanır',
        noKeyRequired: 'Anahtar gerekmez',
        wyzieDesc: 'Wyzie arşivleri ve Stremio OpenSubtitles v3 yansısında kurulumsuz arama',
        optionalKey: 'İsteğe bağlı anahtar',
        getKey: 'Anahtar al ↗',
        osDesc: 'Tam video hash eşleşmesiyle doğrudan OpenSubtitles.com REST sorguları',
        subdlDesc: 'Otomatik ZIP bölüm çıkarmalı film ve dizi sezon paketi arşivi',
        step3Title: 'Yapay zeka çeviri yedeği',
        step3Hint: 'Anında yerleşik çeviri kutudan çıktığı gibi çalışır — API anahtarı gerekmez',
        advancedByokToggle: 'İsteğe bağlı: kendi YZ anahtarınızı ekleyin (B2/C1 deyim notları ve yedek)',
        aiTriggerLabel: 'Çeviri tetikleyicisi',
        aiModeFallback: 'Yalnızca yerel altyazı bulunamadığında yedek olarak kullan',
        aiModeAlways: 'Her zaman yapay zeka çevirisi ekle',
        aiModeOff: 'Kapalı',
        aiProviderLabel: 'Yapay zeka sağlayıcısı (isteğe bağlı)',
        aiKeyLabel: 'Sağlayıcı API anahtarı (isteğe bağlı)',
        aiKeyPlaceholder: 'İsteğe bağlı — yerleşik çeviri için boş bırakın',
        modelOverrideLabel: 'Özel model',
        step4Title: 'Biçimlendirme ve çift dil',
        step4Hint: 'Karakter kodlama düzeltme, işitme engelli filtresi ve çift dilli altyazılar',
        normTitle: 'UTF-8 SRT olarak normalize et',
        normSub: 'Eski kodlamaları ve VTT, ASS veya ZIP arşivlerini UTF-8 SubRip formatına dönüştürür',
        hiTitle: 'İşitme engelliler (HI) dahil',
        hiSub: 'Ses açıklamaları ve konuşmacı etiketleri içeren altyazıları koru',
        dualTitle: 'Çift dilli altyazı',
        dualSub: 'Hedef dili üstte, referans dilinizi altta gösterir',
        idiomTitle: 'Satır içi B2/C1 deyim notları',
        idiomSub: 'Çift dilli altyazılarda argo ifadeler için parantez içinde kısa anlamlar ekler',
        refLangLabel: 'Referans dil (alt satır)',
        step5Title: 'Eklentiyi kur',
        step5Hint: 'Ayarlarınızla kodlanmış manifest bağlantısı',
        installStremio: "Stremio'ya Kur",
        openStremioWeb: "Stremio Web'de Aç",
        copyManifest: 'Manifest bağlantısını kopyala',
        listedOnAddons: "Stremio Addons'ta listeleniyor",
        giveStar: '★ Yıldız ver ↗',
        readyHeadline: "Eklenti Stremio'da hazır!",
        returningHeadline: "RosettaSubs'ı beğendiniz mi?",
        starCalloutDesc: "Diğer Stremio kullanıcılarının RosettaSubs'ı bulmasına yardımcı olun — topluluk dizininde yıldız vermek 2 saniye sürer:",
        starPostBtn: "★ Stremio Addons'ta RosettaSubs'a yıldız ver",
        freeOpenSource: 'Ücretsiz ve açık kaynak',
        starGithub: "★ GitHub'da yıldızla ↗",
        footerTagline: 'RosettaSubs • Açık kaynaklı Stremio altyazı eklentisi',
        supportDev: 'Geliştirmeyi destekle',
        selected: 'seçildi',
        show: 'Göster',
        hide: 'Gizle',
        copied: 'Kopyalandı',
        getGeminiKey: 'Gemini anahtarı al ↗',
        getOpenAiKey: 'OpenAI anahtarı al ↗',
        dualTrack: 'Çift altyazı',
        singleTrack: 'Tek altyazı',
        dualImmersion: 'Çift dilli',
        standardSrt: 'Standart SRT',
        summaryLanguages: 'Diller',
        summarySources: 'Kaynaklar',
        summaryActive: 'aktif',
        summaryAiFallback: 'YZ yedeği',
        summaryBuiltIn: 'Yerleşik',
        summaryDualRef: 'Çift dil referansı',
        openingStremio: "Stremio açılıyor — RosettaSubs'ın keyfini çıkarın!",
        openedStremioWeb: "Stremio Web'de açıldı — RosettaSubs'ın keyfini çıkarın!",
        manifestCopied: "Manifest bağlantısı kopyalandı — RosettaSubs'ın keyfini çıkarın!",
        installNuvio: "Nuvio'da kur",
        openingNuvio: "Nuvio açılıyor — RosettaSubs'ın keyfini çıkarın!",
        compatNote: 'Nuvio, Streamlah ve Stremio uyumlu diğer uygulamalarla da çalışır — manifest bağlantısını yapıştırın.',
        advancedApiKeys: 'Gelişmiş: kişisel API anahtarları (isteğe bağlı)',
        selectLangHint: 'Aşağıdan en az 1 altyazı dili seçin',
        missingTitle: 'Kurulumdan önce eksik zorunlu ayarlar:',
        missingLang: 'Adım 01 — En az 1 altyazı dili seçin',
        missingProvider: 'Adım 02 — En az 1 altyazı kaynağı etkinleştirin',
        goToLangs: 'Dillere git (Adım 01)',
        goToProviders: 'Kaynaklara git (Adım 02)',
        missingDualSameLang: 'Adım 04 — Çift altyazı için 2 farklı dil gerekir (referans dilini değiştirin veya Adım 01’de başka bir dil ekleyin)',
        goToDual: 'Çift altyazıya git (Adım 04)',
        requiredZero: 'Zorunlu (en az 1)',
        cleanAdsTitle: 'Reklam ve jenerikleri temizle',
        cleanAdsSub: 'Site reklamlarını, sosyal tanıtımları ve çeviri ekibi kredilerini kaldırır'
      },
      ru: {
        topbarStar: '★ Оценить в Stremio Addons',
        sponsor: 'Поддержать',
        heroTitle: 'Субтитры для любого релиза, в одну или две дорожки',
        heroSubtitle: 'Субтитры на 30+ языках из OpenSubtitles, SubDL и Wyzie — автоматическое удаление рекламы и титров команд, QA-проверка с автозаменой, умное обучение синхронизации, автоязык по стране, двуязычные дорожки и ИИ-перевод для Stremio, Nuvio и Streamlah',
        specHash: 'MovieHash и умное обучение',
        specQa: 'QA-проверка и автозамена',
        specClean: 'Удаление рекламы и титров',
        specUtf8: 'Нормализация UTF-8 SubRip',
        specDual: 'Двуязычное выравнивание',
        step1Title: 'Языки субтитров',
        step1Hint: 'Выберите языки для отображения в меню плеера Stremio',
        step2Title: 'Источники субтитров',
        step2Hint: 'Запрашиваются параллельно и ранжируются по видео-хэшу и релиз-группе',
        noKeyRequired: 'Ключ не требуется',
        wyzieDesc: 'Поиск без настройки по архивам Wyzie и зеркалу OpenSubtitles v3 от Stremio',
        optionalKey: 'Необязательный ключ',
        getKey: 'Получить ключ ↗',
        osDesc: 'Прямые REST-запросы к OpenSubtitles.com с точным совпадением хэша видео',
        subdlDesc: 'Архив фильмов и сезонных паков сериалов с автоматической распаковкой ZIP',
        step3Title: 'Резервный ИИ-перевод',
        step3Hint: 'Мгновенный встроенный перевод работает из коробки — API-ключ не нужен',
        advancedByokToggle: 'Дополнительно: свой ИИ-ключ (идиомы B2/C1 и резерв)',
        aiTriggerLabel: 'Условие перевода',
        aiModeFallback: 'Только когда отсутствуют оригинальные субтитры',
        aiModeAlways: 'Всегда добавлять дорожку с ИИ-переводом',
        aiModeOff: 'Выкл',
        aiProviderLabel: 'Провайдер ИИ (опционально)',
        aiKeyLabel: 'API-ключ провайдера (опционально)',
        aiKeyPlaceholder: 'Опционально — оставьте пустым для встроенного перевода',
        modelOverrideLabel: 'Модель',
        step4Title: 'Форматирование и погружение',
        step4Hint: 'Нормализация кодировки, фильтр для слабослышащих и двуязычные субтитры',
        normTitle: 'Нормализовать в UTF-8 SRT',
        normSub: 'Конвертирует старые кодировки и архивы VTT, ASS или ZIP в UTF-8 SubRip',
        hiTitle: 'Включать для слабослышащих (HI)',
        hiSub: 'Сохранять дорожки с описанием звуков и именами говорящих',
        dualTitle: 'Двуязычное погружение',
        dualSub: 'Показывает изучаемый язык сверху, а ваш опорный язык снизу',
        idiomTitle: 'Примечания к идиомам B2/C1',
        idiomSub: 'Добавляет краткие значения сленга в скобках на двуязычных дорожках',
        refLangLabel: 'Опорный язык (нижняя строка)',
        step5Title: 'Установить аддон',
        step5Hint: 'Ссылка на манифест с закодированными настройками',
        installStremio: 'Установить в Stremio',
        openStremioWeb: 'Открыть в Stremio Web',
        copyManifest: 'Скопировать URL манифеста',
        listedOnAddons: 'В каталоге Stremio Addons',
        giveStar: '★ Поставить звезду ↗',
        readyHeadline: 'Аддон готов к работе в Stremio!',
        returningHeadline: 'Нравится RosettaSubs?',
        starCalloutDesc: 'Помогите другим пользователям Stremio найти RosettaSubs — поставьте звезду в каталоге за 2 секунды:',
        starPostBtn: '★ Поставить звезду RosettaSubs в Stremio Addons',
        freeOpenSource: 'Бесплатно и с открытым кодом',
        starGithub: '★ Звезда на GitHub ↗',
        footerTagline: 'RosettaSubs • Открытый аддон субтитров для Stremio',
        supportDev: 'Поддержать разработку',
        selected: 'выбрано',
        show: 'Показать',
        hide: 'Скрыть',
        copied: 'Скопировано',
        getGeminiKey: 'Получить ключ Gemini ↗',
        getOpenAiKey: 'Получить ключ OpenAI ↗',
        dualTrack: 'Двойная дорожка',
        singleTrack: 'Одна дорожка',
        dualImmersion: 'Двойной режим',
        standardSrt: 'Стандартный SRT',
        summaryLanguages: 'Языки',
        summarySources: 'Источники',
        summaryActive: 'активно',
        summaryAiFallback: 'ИИ-перевод',
        summaryBuiltIn: 'Встроенный',
        summaryDualRef: 'Опорный язык',
        openingStremio: 'Открываем Stremio — приятного просмотра с RosettaSubs!',
        openedStremioWeb: 'Открыто в Stremio Web — приятного просмотра с RosettaSubs!',
        manifestCopied: 'URL манифеста скопирован — приятного просмотра с RosettaSubs!',
        installNuvio: 'Установить в Nuvio',
        openingNuvio: 'Открываем Nuvio — приятного просмотра с RosettaSubs!',
        compatNote: 'Также работает с Nuvio, Streamlah и другими Stremio-совместимыми приложениями — вставьте URL манифеста.',
        advancedApiKeys: 'Дополнительно: личные API-ключи (необязательно)',
        selectLangHint: 'Выберите ниже хотя бы 1 язык субтитров',
        missingTitle: 'Перед установкой не хватает обязательных параметров:',
        missingLang: 'Шаг 01 — Выберите хотя бы 1 язык субтитров',
        missingProvider: 'Шаг 02 — Включите хотя бы 1 источник субтитров',
        goToLangs: 'К выбору языков (Шаг 01)',
        goToProviders: 'К источникам (Шаг 02)',
        missingDualSameLang: 'Шаг 04 — Для двойных субтитров нужны 2 разных языка (измените язык-основу или добавьте другой на Шаге 01)',
        goToDual: 'К двойным субтитрам (Шаг 04)',
        requiredZero: 'Обязательно (мин. 1)',
        cleanAdsTitle: 'Удалять рекламу и титры команд',
        cleanAdsSub: 'Убирает рекламу сайтов, промо в соцсетях и титры переводчиков'
      },
      ar: {
        topbarStar: '★ قيّمنا على Stremio Addons',
        sponsor: 'دعم',
        heroTitle: 'ترجمات لكل إصدار، في مسار واحد أو مسارين',
        heroSubtitle: 'ترجمات بأكثر من 30 لغة من OpenSubtitles وSubDL وWyzie — مع إزالة الإعلانات والاعتمادات تلقائيًا، فحص QA واستبدال بديل، تعلم ذكي للمزامنة، لغة تلقائية حسب البلد، مسارات ثنائية اللغة وترجمة AI فورية لـ Stremio وNuvio وStreamlah',
        specHash: 'MovieHash وتعلم ذكي للمزامنة',
        specQa: 'فحص QA واستبدال تلقائي',
        specClean: 'إزالة الإعلانات والاعتمادات',
        specUtf8: 'توحيد UTF-8 SubRip',
        specDual: 'محاذاة ثنائية اللغة',
        step1Title: 'لغات الترجمة',
        step1Hint: 'اختر اللغات التي ستظهر في مشغل Stremio',
        step2Title: 'مصادر الترجمة',
        step2Hint: 'يتم البحث فيها بالتوازي وترتيبها حسب بصمة الفيديو ونسخة الإصدار',
        noKeyRequired: 'لا يتطلب مفتاح',
        wyzieDesc: 'بحث فوري بدون إعدادات في أرشيف Wyzie ومرآة OpenSubtitles v3 الخاصة بـ Stremio',
        optionalKey: 'مفتاح اختياري',
        getKey: 'احصل على مفتاح ↗',
        osDesc: 'استعلامات مباشرة من OpenSubtitles.com مع مطابقة دقيقة لبصمة الفيديو',
        subdlDesc: 'أرشيف أفلام ومواسم مسلسلات كاملة مع فك ضغط تلقائي لملفات ZIP',
        step3Title: 'الترجمة الاحتياطية بالذكاء الاصطناعي',
        step3Hint: 'تعمل الترجمة المدمجة الفورية تلقائياً — بدون الحاجة إلى مفتاح API',
        advancedByokToggle: 'اختياري: أضف مفتاح الذكاء الاصطناعي الخاص بك (ملاحظات B2/C1 ونسخة احتياطية)',
        aiTriggerLabel: 'مشغّل الترجمة',
        aiModeFallback: 'احتياطي فقط عند غياب الترجمة الأصلية',
        aiModeAlways: 'تضمين مسار مترجم بالذكاء الاصطناعي دائماً',
        aiModeOff: 'إيقاف',
        aiProviderLabel: 'مزود الذكاء الاصطناعي (ترقية اختيارية)',
        aiKeyLabel: 'مفتاح API للمزود (اختياري)',
        aiKeyPlaceholder: 'اختياري — اتركه فارغاً للترجمة المدمجة',
        modelOverrideLabel: 'تخصيص النموذج',
        step4Title: 'التنسيق والترجمة المزدوجة',
        step4Hint: 'توحيد الترميز، فلتر ضعاف السمع، والترجمة المزدوجة',
        normTitle: 'توحيد إلى UTF-8 SRT',
        normSub: 'يحول الترميزات القديمة وملفات VTT أو ASS أو ZIP إلى UTF-8 SubRip',
        hiTitle: 'تضمين ترجمات ضعاف السمع (HI)',
        hiSub: 'الاحتفاظ بالمسارات التي تحتوي على وصف الأصوات وأسماء المتحدثين',
        dualTitle: 'ترجمة مزدوجة ثنائية اللغة',
        dualSub: 'يعرض اللغة المستهدفة في الأعلى ولغتك المرجعية في الأسفل',
        idiomTitle: 'ملاحظات المصطلحات B2/C1',
        idiomSub: 'يضيف معاني مختصرة بين قوسين للتعابير العامية في المسارات المزدوجة',
        refLangLabel: 'اللغة المرجعية (السطر السفلي)',
        step5Title: 'تثبيت الإضافة',
        step5Hint: 'رابط الإضافة مشفّر بإعداداتك',
        installStremio: 'تثبيت في Stremio',
        openStremioWeb: 'فتح في Stremio Web',
        copyManifest: 'نسخ رابط الإضافة',
        listedOnAddons: 'مدرج في Stremio Addons',
        giveStar: '★ امنحنا نجمة ↗',
        readyHeadline: 'الإضافة جاهزة في Stremio!',
        returningHeadline: 'هل تعجبك إضافة RosettaSubs؟',
        starCalloutDesc: 'ساعد مستخدمي Stremio الآخرين في العثور على RosettaSubs — يستغرق الأمر ثانيتين لمنحها نجمة في الدليل:',
        starPostBtn: '★ امنح RosettaSubs نجمة على Stremio Addons',
        freeOpenSource: 'مجاني ومفتوح المصدر',
        starGithub: '★ نجمة على GitHub ↗',
        footerTagline: 'RosettaSubs • إضافة ترجمة مفتوحة المصدر لـ Stremio',
        supportDev: 'دعم التطوير',
        selected: 'محددة',
        show: 'إظهار',
        hide: 'إخفاء',
        copied: 'تم النسخ',
        getGeminiKey: 'مفتاح Gemini ↗',
        getOpenAiKey: 'مفتاح OpenAI ↗',
        dualTrack: 'مسار مزدوج',
        singleTrack: 'مسار مفرد',
        dualImmersion: 'ثنائي اللغة',
        standardSrt: 'SRT قياسي',
        summaryLanguages: 'اللغات',
        summarySources: 'المصادر',
        summaryActive: 'نشط',
        summaryAiFallback: 'ترجمة الذكاء الاصطناعي',
        summaryBuiltIn: 'مدمج',
        summaryDualRef: 'مرجع مزدوج',
        openingStremio: 'جارٍ فتح Stremio — استمتع بـ RosettaSubs!',
        openedStremioWeb: 'تم الفتح في Stremio Web — استمتع بـ RosettaSubs!',
        manifestCopied: 'تم نسخ الرابط — استمتع بـ RosettaSubs!',
        installNuvio: 'تثبيت في Nuvio',
        openingNuvio: 'جارٍ فتح Nuvio — استمتع بـ RosettaSubs!',
        compatNote: 'يعمل أيضًا مع Nuvio وStreamlah والتطبيقات المتوافقة مع Stremio — الصق رابط الإضافة.',
        advancedApiKeys: 'متقدم: مفاتيح API الشخصية (اختياري)',
        selectLangHint: 'اختر لغة ترجمة واحدة على الأقل أدناه',
        missingTitle: 'توجد إعدادات مطلوبة مفقودة قبل التثبيت:',
        missingLang: 'الخطوة 01 — اختر لغة ترجمة واحدة على الأقل',
        missingProvider: 'الخطوة 02 — فعّل مصدر ترجمة واحد على الأقل',
        goToLangs: 'الانتقال إلى اللغات (الخطوة 01)',
        goToProviders: 'الانتقال إلى المصادر (الخطوة 02)',
        missingDualSameLang: 'الخطوة 04 — تتطلب الترجمة المزدوجة لغتين مختلفتين (غيّر اللغة المرجعية أو أضف لغة أخرى في الخطوة 01)',
        goToDual: 'الانتقال إلى الترجمة المزدوجة (الخطوة 04)',
        requiredZero: 'مطلوب (1 على الأقل)',
        cleanAdsTitle: 'إزالة الإعلانات والاعتمادات',
        cleanAdsSub: 'يزيل إعلانات المواقع وترويجات التواصل واعتمادات فرق الترجمة'
      },
      id: {
        topbarStar: '★ Beri bintang di Stremio Addons',
        sponsor: 'Dukung',
        heroTitle: 'Subtitle untuk setiap rilis, dalam satu atau dua jalur',
        heroSubtitle: 'Subtitle dalam 30+ bahasa dari OpenSubtitles, SubDL, dan Wyzie — dengan pembersihan iklan & kredit otomatis, cek QA fallback, pembelajaran sinkronisasi, bahasa otomatis per negara, subtitle dwibahasa, dan terjemahan AI untuk Stremio, Nuvio & Streamlah',
        specHash: 'MovieHash & pembelajaran cerdas',
        specQa: 'Cek QA & fallback otomatis',
        specClean: 'Hapus iklan & kredit',
        specUtf8: 'Normalisasi UTF-8 SubRip',
        specDual: 'Penyelarasan dwibahasa',
        step1Title: 'Bahasa subtitle',
        step1Hint: 'Pilih bahasa yang akan ditampilkan di menu pemutar Stremio',
        step2Title: 'Sumber subtitle',
        step2Hint: 'Dicari secara paralel dan diurutkan berdasarkan hash video serta grup rilis',
        noKeyRequired: 'Tanpa kunci API',
        wyzieDesc: 'Pencarian tanpa konfigurasi di arsip Wyzie dan mirror OpenSubtitles v3 Stremio',
        optionalKey: 'Kunci opsional',
        getKey: 'Dapatkan kunci ↗',
        osDesc: 'Kueri REST langsung ke OpenSubtitles.com dengan pencocokan hash video yang presisi',
        subdlDesc: 'Arsip film dan paket musim serial TV dengan ekstraksi ZIP otomatis',
        step3Title: 'Cadangan terjemahan AI',
        step3Hint: 'Terjemahan bawaan instan langsung berfungsi — tidak perlu kunci API',
        advancedByokToggle: 'Opsional: gunakan kunci AI sendiri (catatan idiom B2/C1 & cadangan)',
        aiTriggerLabel: 'Pemicu terjemahan',
        aiModeFallback: 'Cadangan hanya saat subtitle asli tidak tersedia',
        aiModeAlways: 'Selalu sertakan jalur terjemahan AI',
        aiModeOff: 'Nonaktif',
        aiProviderLabel: 'Penyedia AI (opsional)',
        aiKeyLabel: 'Kunci API penyedia (opsional)',
        aiKeyPlaceholder: 'Opsional — kosongkan untuk terjemahan bawaan',
        modelOverrideLabel: 'Ganti model',
        step4Title: 'Format & dwibahasa',
        step4Hint: 'Normalisasi encoding, filter tunarungu, dan penumpukan subtitle dwibahasa',
        normTitle: 'Normalisasi ke UTF-8 SRT',
        normSub: 'Mengonversi encoding lama serta arsip VTT, ASS, atau ZIP menjadi UTF-8 SubRip',
        hiTitle: 'Sertakan tunarungu (HI)',
        hiSub: 'Pertahankan jalur dengan deskripsi suara dan label pembicara',
        dualTitle: 'Imersi dwibahasa',
        dualSub: 'Menampilkan bahasa target di atas dan bahasa referensi Anda di bawah',
        idiomTitle: 'Catatan idiom B2/C1 sebaris',
        idiomSub: 'Menambahkan arti singkat dalam tanda kurung untuk slang pada jalur ganda',
        refLangLabel: 'Bahasa referensi (baris bawah)',
        step5Title: 'Pasang add-on',
        step5Hint: 'URL manifes yang dikodekan dengan pengaturan Anda',
        installStremio: 'Pasang di Stremio',
        openStremioWeb: 'Buka di Stremio Web',
        copyManifest: 'Salin URL manifes',
        listedOnAddons: 'Terdaftar di Stremio Addons',
        giveStar: '★ Beri bintang ↗',
        readyHeadline: 'Add-on siap di Stremio!',
        returningHeadline: 'Suka dengan RosettaSubs?',
        starCalloutDesc: 'Bantu pengguna Stremio lainnya menemukan RosettaSubs — hanya butuh 2 detik untuk memberi bintang di direktori komunitas:',
        starPostBtn: '★ Beri bintang RosettaSubs di Stremio Addons',
        freeOpenSource: 'Gratis & sumber terbuka',
        starGithub: '★ Bintang di GitHub ↗',
        footerTagline: 'RosettaSubs • Add-on subtitle sumber terbuka untuk Stremio',
        supportDev: 'Dukung pengembangan',
        selected: 'dipilih',
        show: 'Tampilkan',
        hide: 'Sembunyikan',
        copied: 'Disalin',
        getGeminiKey: 'Dapatkan kunci Gemini ↗',
        getOpenAiKey: 'Dapatkan kunci OpenAI ↗',
        dualTrack: 'Jalur ganda',
        singleTrack: 'Jalur tunggal',
        dualImmersion: 'Imersi ganda',
        standardSrt: 'SRT standar',
        summaryLanguages: 'Bahasa',
        summarySources: 'Sumber',
        summaryActive: 'aktif',
        summaryAiFallback: 'Cadangan AI',
        summaryBuiltIn: 'Bawaan',
        summaryDualRef: 'Referensi ganda',
        openingStremio: 'Membuka Stremio — selamat menikmati RosettaSubs!',
        openedStremioWeb: 'Dibuka di Stremio Web — selamat menikmati RosettaSubs!',
        manifestCopied: 'URL manifes disalin — selamat menikmati RosettaSubs!',
        installNuvio: 'Pasang di Nuvio',
        openingNuvio: 'Membuka Nuvio — selamat menikmati RosettaSubs!',
        compatNote: 'Juga berfungsi di Nuvio, Streamlah & aplikasi lain yang kompatibel dengan Stremio — tempel URL manifes.',
        advancedApiKeys: 'Lanjutan: kunci API pribadi (opsional)',
        selectLangHint: 'Pilih minimal 1 bahasa subtitle di bawah',
        missingTitle: 'Pengaturan wajib belum lengkap sebelum memasang:',
        missingLang: 'Langkah 01 — Pilih minimal 1 bahasa subtitle',
        missingProvider: 'Langkah 02 — Aktifkan minimal 1 sumber subtitle',
        goToLangs: 'Ke pilihan bahasa (Langkah 01)',
        goToProviders: 'Ke sumber (Langkah 02)',
        missingDualSameLang: 'Langkah 04 — Subtitle ganda memerlukan 2 bahasa berbeda (ubah bahasa referensi atau tambahkan bahasa lain di Langkah 01)',
        goToDual: 'Ke subtitle ganda (Langkah 04)',
        requiredZero: 'Wajib (min. 1)',
        cleanAdsTitle: 'Hapus iklan & kredit',
        cleanAdsSub: 'Menghapus iklan situs, promo sosial, dan kredit tim penerjemah'
      },
      pl: {
        topbarStar: '★ Oceń na Stremio Addons',
        sponsor: 'Wesprzyj',
        heroTitle: 'Napisy do każdego wydania, w jednej lub dwóch ścieżkach',
        heroSubtitle: 'Napisy w ponad 30 językach z OpenSubtitles, SubDL i Wyzie — z automatycznym usuwaniem reklam i napisów ekip, kontrolą QA z fallbackiem, inteligentnym uczeniem synchronizacji, językiem wg kraju, ścieżkami dwujęzycznymi i tłumaczeniem AI dla Stremio, Nuvio i Streamlah',
        specHash: 'MovieHash i uczenie synchronizacji',
        specQa: 'Kontrola QA i auto-fallback',
        specClean: 'Usuwanie reklam i napisów ekip',
        specUtf8: 'Normalizacja UTF-8 SubRip',
        specDual: 'Wyrównanie dwujęzyczne',
        step1Title: 'Języki napisów',
        step1Hint: 'Wybierz języki wyświetlane w menu odtwarzacza Stremio',
        step2Title: 'Źródła napisów',
        step2Hint: 'Odpytywane równolegle i sortowane według hasha wideo oraz grupy wydania',
        noKeyRequired: 'Bez klucza API',
        wyzieDesc: 'Bezkonfiguracyjne wyszukiwanie w archiwach Wyzie i lustrze OpenSubtitles v3 Stremio',
        optionalKey: 'Klucz opcjonalny',
        getKey: 'Pobierz klucz ↗',
        osDesc: 'Bezpośrednie zapytania REST do OpenSubtitles.com z dokładnym dopasowaniem hasha',
        subdlDesc: 'Archiwum filmów i paczek sezonów seriali z automatycznym rozpakowywaniem ZIP',
        step3Title: 'Zapasowe tłumaczenie AI',
        step3Hint: 'Natychmiastowe wbudowane tłumaczenie działa od razu — klucz API nie jest wymagany',
        advancedByokToggle: 'Opcjonalnie: własny klucz AI (notatki B2/C1 i zapasowy silnik)',
        aiTriggerLabel: 'Wyzwalacz tłumaczenia',
        aiModeFallback: 'Tylko gdy brakuje natywnych napisów',
        aiModeAlways: 'Zawsze dołączaj ścieżkę przetłumaczoną przez AI',
        aiModeOff: 'Wyłączone',
        aiProviderLabel: 'Dostawca AI (opcjonalnie)',
        aiKeyLabel: 'Klucz API dostawcy (opcjonalny)',
        aiKeyPlaceholder: 'Opcjonalnie — zostaw puste dla wbudowanego tłumaczenia',
        modelOverrideLabel: 'Własny model',
        step4Title: 'Formatowanie i immersja',
        step4Hint: 'Normalizacja kodowania, filtr dla niesłyszących i napisy dwujęzyczne',
        normTitle: 'Normalizuj do UTF-8 SRT',
        normSub: 'Konwertuje stare kodowania oraz archiwa VTT, ASS lub ZIP do UTF-8 SubRip',
        hiTitle: 'Uwzględnij dla niesłyszących (HI)',
        hiSub: 'Zachowaj ścieżki z opisami dźwięków i oznaczeniami mówiących',
        dualTitle: 'Imersja dwujęzyczna',
        dualSub: 'Wyświetla język docelowy na górze, a Twój język referencyjny na dole',
        idiomTitle: 'Notatki idiomatyczne B2/C1 w linii',
        idiomSub: 'Dodaje krótkie znaczenia slangu w nawiasach na ścieżkach podwójnych',
        refLangLabel: 'Język referencyjny (dolna linia)',
        step5Title: 'Zainstaluj dodatek',
        step5Hint: 'Adres URL manifestu zakodowany z Twoimi ustawieniami',
        installStremio: 'Zainstaluj w Stremio',
        openStremioWeb: 'Otwórz w Stremio Web',
        copyManifest: 'Skopiuj URL manifestu',
        listedOnAddons: 'Dostępny w Stremio Addons',
        giveStar: '★ Daj gwiazdkę ↗',
        readyHeadline: 'Dodatek gotowy w Stremio!',
        returningHeadline: 'Podoba Ci się RosettaSubs?',
        starCalloutDesc: 'Pomóż innym użytkownikom Stremio znaleźć RosettaSubs — przyznanie gwiazdki w katalogu zajmuje 2 sekundy:',
        starPostBtn: '★ Daj gwiazdkę RosettaSubs na Stremio Addons',
        freeOpenSource: 'Darmowy i open-source',
        starGithub: '★ Gwiazdka na GitHubie ↗',
        footerTagline: 'RosettaSubs • Otwartoźródłowy dodatek napisów dla Stremio',
        supportDev: 'Wesprzyj rozwój',
        selected: 'wybrano',
        show: 'Pokaż',
        hide: 'Ukryj',
        copied: 'Skopiowano',
        getGeminiKey: 'Pobierz klucz Gemini ↗',
        getOpenAiKey: 'Pobierz klucz OpenAI ↗',
        dualTrack: 'Podwójna ścieżka',
        singleTrack: 'Pojedyncza ścieżka',
        dualImmersion: 'Tryb dwujęzyczny',
        standardSrt: 'Standardowy SRT',
        summaryLanguages: 'Języki',
        summarySources: 'Źródła',
        summaryActive: 'aktywne',
        summaryAiFallback: 'Zapasowe AI',
        summaryBuiltIn: 'Wbudowane',
        summaryDualRef: 'Język referencyjny',
        openingStremio: 'Otwieranie Stremio — miłego oglądania z RosettaSubs!',
        openedStremioWeb: 'Otwarto w Stremio Web — miłego oglądania z RosettaSubs!',
        manifestCopied: 'Skopiowano URL manifestu — miłego oglądania z RosettaSubs!',
        installNuvio: 'Zainstaluj w Nuvio',
        openingNuvio: 'Otwieranie Nuvio — miłego oglądania z RosettaSubs!',
        compatNote: 'Działa też w Nuvio, Streamlah i innych aplikacjach zgodnych ze Stremio — wklej URL manifestu.',
        advancedApiKeys: 'Zaawansowane: własne klucze API (opcjonalnie)',
        selectLangHint: 'Wybierz poniżej co najmniej 1 język napisów',
        missingTitle: 'Brakuje wymaganych ustawień przed instalacją:',
        missingLang: 'Krok 01 — Wybierz co najmniej 1 język napisów',
        missingProvider: 'Krok 02 — Włącz co najmniej 1 źródło napisów',
        goToLangs: 'Przejdź do języków (Krok 01)',
        goToProviders: 'Przejdź do źródeł (Krok 02)',
        missingDualSameLang: 'Krok 04 — Podwójne napisy wymagają 2 różnych języków (zmień język referencyjny lub dodaj inny w Kroku 01)',
        goToDual: 'Przejdź do podwójnych napisów (Krok 04)',
        requiredZero: 'Wymagane (min. 1)',
        cleanAdsTitle: 'Usuwaj reklamy i napisy ekip',
        cleanAdsSub: 'Usuwa reklamy stron, promocje w sieciach i napisy zespołów tłumaczy'
      }
    };

    const BROWSER_TO_SUB_LANG = {
      'pt-br': 'pob',
      pt: 'por',
      es: 'spa',
      fr: 'fre',
      de: 'ger',
      it: 'ita',
      ro: 'ron',
      tr: 'tur',
      ru: 'rus',
      ar: 'ara',
      id: 'ind',
      ms: 'may',
      pl: 'pol',
      hi: 'hin',
      he: 'heb',
      iw: 'heb',
      hr: 'hrv',
      sr: 'srp',
      nl: 'nld',
      sv: 'swe',
      el: 'ell',
      bg: 'bul',
      ja: 'jpn',
      ko: 'kor',
      zh: 'zho',
      vi: 'vie',
      uk: 'ukr',
      hu: 'hun',
      cs: 'ces',
      da: 'dan',
      fi: 'fin',
      no: 'nor',
      nb: 'nor',
      nn: 'nor',
      th: 'tha',
      fa: 'per',
      en: 'eng'
    };

    function detectBrowserLocales() {
      const list = Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : [navigator.language || 'en'];
      return list.map((l) => String(l || '').toLowerCase().replace(/_/g, '-')).filter(Boolean);
    }

    function detectInitialUiLang() {
      try {
        const saved = localStorage.getItem('rosettasubs_ui_lang');
        if (saved && UI_TRANSLATIONS[saved]) return saved;
      } catch (_e) {}
      const locales = detectBrowserLocales();
      for (const loc of locales) {
        const base = loc.split('-')[0];
        if (UI_TRANSLATIONS[base]) return base;
      }
      return 'en';
    }

    let currentUiLang = detectInitialUiLang();
    function t(key) {
      const dict = UI_TRANSLATIONS[currentUiLang] || UI_TRANSLATIONS.en;
      return dict[key] || UI_TRANSLATIONS.en[key] || key;
    }

    const SAMPLE_LINES = {
      jpn: { text: '目が覚めたか、ネオ', note: '[目が覚める: wake up to reality]' },
      spa: { text: 'No manches, despierta ya', note: '[no manches: no way]' },
      fre: { text: 'Tu racontes des salades, Néo', note: '[raconter des salades: spin tales]' },
      ger: { text: 'Mach mir nichts vor, Neo', note: '[vormachen: fool someone]' },
      pob: { text: 'Acorda pra vida, Neo', note: '[acordar pra vida: get real]' },
      por: { text: 'Acorda para a vida, Neo', note: '[acordar: wake up]' },
      ita: { text: 'Apri gli occhi, Neo', note: '[aprire gli occhi: face facts]' },
      kor: { text: '정신 차려, 네오', note: '[정신 차리다: come to your senses]' },
      eng: { text: 'Wake up, Neo', note: '[wake up: see what is real]' }
    };

    const langGrid = document.getElementById('langGrid');
    const selectedChips = document.getElementById('selectedChips');
    const langCountBadge = document.getElementById('langCountBadge');
    const summaryBar = document.getElementById('summaryBar');
    const uiLangSelect = document.getElementById('uiLangSelect');

    const rawEncodedPath = window.location.pathname.replace(/\\/configure\\/?$/, '').replace(/^\\/+|\\/+$/g, '');
    const hasEncodedUrlToken = Boolean(rawEncodedPath) && /(?:^|\\/)eyJ[A-Za-z0-9+/=_-]+/.test(rawEncodedPath);
    const initialLangList =
      hasEncodedUrlToken && Array.isArray(INITIAL_CONFIG.languages) && INITIAL_CONFIG.languages.length
        ? INITIAL_CONFIG.languages.slice()
        : [];

    const selectedLangs = new Set(initialLangList);
    const langByCode = new Map(LANGUAGES.map((l) => [l.iso639_2, l]));
    const pillElements = new Map();

    function renderChips() {
      selectedChips.innerHTML = '';
      if (selectedLangs.size === 0) {
        const noteVisible = document.getElementById('langRequiredNote')?.classList.contains('visible');
        if (!noteVisible) {
          const empty = document.createElement('span');
          empty.className = 'hint';
          empty.style.color = '#fbbf24';
          empty.textContent = t('selectLangHint');
          selectedChips.appendChild(empty);
        }
      }
      selectedLangs.forEach((code) => {
        const entry = langByCode.get(code);
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.appendChild(document.createTextNode((entry ? entry.name : code) + ' '));
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.title = 'Remove ' + (entry ? entry.name : code);
        rm.textContent = '×';
        rm.addEventListener('click', () => {
          selectedLangs.delete(code);
          const pillObj = pillElements.get(code);
          if (pillObj) {
            pillObj.cb.checked = false;
            pillObj.lbl.classList.remove('active');
          }
          updateLinks();
        });
        chip.appendChild(rm);
        selectedChips.appendChild(chip);
      });
      langCountBadge.textContent = selectedLangs.size + ' ' + t('selected');
    }

    LANGUAGES.forEach((lang) => {
      const lbl = document.createElement('label');
      const isChecked = selectedLangs.has(lang.iso639_2);
      lbl.className = 'pill' + (isChecked ? ' active' : '');
      lbl.dataset.search = (lang.name + ' ' + lang.iso639_2 + ' ' + lang.iso639_1).toLowerCase();

      const left = document.createElement('span');
      left.className = 'pill-left';

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = lang.iso639_2;
      cb.checked = isChecked;
      cb.addEventListener('change', () => {
        if (cb.checked) {
          selectedLangs.add(lang.iso639_2);
          lbl.classList.add('active');
        } else {
          selectedLangs.delete(lang.iso639_2);
          lbl.classList.remove('active');
        }
        updateLinks();
      });

      const nameSpan = document.createElement('span');
      nameSpan.className = 'pill-name';
      nameSpan.textContent = lang.name;

      const codeSpan = document.createElement('span');
      codeSpan.className = 'pill-code';
      codeSpan.textContent = lang.iso639_2.toUpperCase();

      left.appendChild(cb);
      left.appendChild(nameSpan);
      lbl.appendChild(left);
      lbl.appendChild(codeSpan);
      langGrid.appendChild(lbl);
      pillElements.set(lang.iso639_2, { lbl, cb });
    });

    const provWyzie = document.getElementById('provWyzie');
    const provOs = document.getElementById('provOs');
    const provSubdl = document.getElementById('provSubdl');
    const osKey = document.getElementById('osKey');
    const subdlKey = document.getElementById('subdlKey');
    const aiMode = document.getElementById('aiMode');
    const proxySubtitles = document.getElementById('proxySubtitles');
    const includeHi = document.getElementById('includeHi');
    const removeAds = document.getElementById('removeAds');
    const dualSubtitles = document.getElementById('dualSubtitles');
    const dualSubtitlesNativeLang = document.getElementById('dualSubtitlesNativeLang');

    LANGUAGES.forEach((lang) => {
      const opt = document.createElement('option');
      opt.value = lang.iso639_2;
      opt.textContent = lang.name + ' (' + lang.iso639_2.toUpperCase() + ')';
      dualSubtitlesNativeLang.appendChild(opt);
    });

    provWyzie.checked = INITIAL_CONFIG.providers.includes('wyzie');
    provOs.checked = INITIAL_CONFIG.providers.includes('opensubtitles');
    provSubdl.checked = INITIAL_CONFIG.providers.includes('subdl');
    osKey.value = INITIAL_CONFIG.openSubtitlesApiKey || '';
    subdlKey.value = INITIAL_CONFIG.subdlApiKey || '';
    const providerKeysDrawer = document.getElementById('providerKeysDrawer');
    if (providerKeysDrawer && (osKey.value.trim() || subdlKey.value.trim())) {
      providerKeysDrawer.open = true;
    }
    aiMode.value = INITIAL_CONFIG.aiMode || 'fallback';
    proxySubtitles.checked = INITIAL_CONFIG.proxySubtitles !== false;
    includeHi.checked = INITIAL_CONFIG.includeHearingImpaired !== false;
    removeAds.checked = INITIAL_CONFIG.removeAds !== false;
    dualSubtitles.checked = Boolean(INITIAL_CONFIG.dualSubtitles);
    const defaultNativeLang = INITIAL_CONFIG.dualSubtitlesNativeLang || 'eng';
    dualSubtitlesNativeLang.value = defaultNativeLang;

    function applyUiLanguage(langCode) {
      currentUiLang = UI_TRANSLATIONS[langCode] ? langCode : 'en';
      if (uiLangSelect) uiLangSelect.value = currentUiLang;
      document.documentElement.lang = currentUiLang;
      document.documentElement.dir = currentUiLang === 'ar' ? 'rtl' : 'ltr';
      document.querySelectorAll('[data-i18n]').forEach((el) => {
        const key = el.getAttribute('data-i18n');
        if (key) el.textContent = t(key);
      });
      document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
        const key = el.getAttribute('data-i18n-placeholder');
        if (key) el.setAttribute('placeholder', t(key));
      });
      document.querySelectorAll('.eye-btn').forEach((btn) => {
        const input = document.getElementById(btn.dataset.target);
        if (!input) return;
        btn.textContent = input.type === 'password' ? t('show') : t('hide');
      });
      if (activeStarHeadlineKey) {
        const headline = document.getElementById('starCalloutHeadline');
        if (headline) headline.textContent = t(activeStarHeadlineKey);
      }
      updateLinks();
    }

    if (uiLangSelect) {
      uiLangSelect.addEventListener('change', () => {
        const chosenUi = uiLangSelect.value;
        try {
          localStorage.setItem('rosettasubs_ui_lang', chosenUi);
        } catch (_e) {}
        applyUiLanguage(chosenUi);
      });
    }

    osKey.addEventListener('input', () => {
      if (osKey.value.trim()) provOs.checked = true;
      updateLinks();
    });
    subdlKey.addEventListener('input', () => {
      if (subdlKey.value.trim()) provSubdl.checked = true;
      updateLinks();
    });

    document.querySelectorAll('.eye-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = document.getElementById(btn.dataset.target);
        if (!input) return;
        const isPwd = input.type === 'password';
        input.type = isPwd ? 'text' : 'password';
        btn.textContent = isPwd ? t('hide') : t('show');
      });
    });

    [provWyzie, provOs, provSubdl, osKey, subdlKey, aiMode, proxySubtitles, includeHi, removeAds, dualSubtitles, dualSubtitlesNativeLang].forEach((el) => {
      el.addEventListener('input', updateLinks);
      el.addEventListener('change', updateLinks);
    });

    function toBase64Url(str) {
      const bytes = new TextEncoder().encode(str);
      let bin = '';
      bytes.forEach((b) => (bin += String.fromCharCode(b)));
      return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
    }

    function buildCurrentConfig() {
      const providers = [];
      if (provWyzie.checked) providers.push('wyzie');
      if (provOs.checked) providers.push('opensubtitles');
      if (provSubdl.checked) providers.push('subdl');
      if (providers.length === 0) providers.push('wyzie');

      const cfg = {
        languages: Array.from(selectedLangs),
        providers,
        aiMode: aiMode.value,
        proxySubtitles: proxySubtitles.checked,
        includeHearingImpaired: includeHi.checked,
        removeAds: removeAds.checked,
        dualSubtitles: dualSubtitles.checked,
        dualSubtitlesNativeLang: dualSubtitlesNativeLang.value || 'eng'
      };
      if (osKey.value.trim()) cfg.openSubtitlesApiKey = osKey.value.trim();
      if (subdlKey.value.trim()) cfg.subdlApiKey = subdlKey.value.trim();
      return cfg;
    }

    function syncVisualStates(cfg) {
      document.getElementById('cardWyzie').classList.toggle('active', provWyzie.checked);
      document.getElementById('cardOs').classList.toggle('active', provOs.checked);
      document.getElementById('cardSubdl').classList.toggle('active', provSubdl.checked);

      const dualDetails = document.getElementById('dualDetails');
      dualDetails.classList.toggle('disabled', !cfg.dualSubtitles);
      const dualSameLangNote = document.getElementById('dualSameLangNote');
      if (dualSameLangNote) {
        dualSameLangNote.classList.toggle('visible', hasSameLangDualConflict());
      }

      // Update live cinema preview
      const nativeCode = cfg.dualSubtitlesNativeLang || 'eng';
      const primaryCode = cfg.languages.find((l) => l !== nativeCode) || cfg.languages[0] || 'jpn';
      const sample = SAMPLE_LINES[primaryCode] || SAMPLE_LINES.jpn;
      const refSample = SAMPLE_LINES[nativeCode] || SAMPLE_LINES.eng;
      document.getElementById('previewPrimaryText').textContent = sample.text;
      const secEl = document.getElementById('previewSecondaryText');
      secEl.textContent = refSample.text;
      secEl.style.display = cfg.dualSubtitles ? 'block' : 'none';
      document.getElementById('previewTrackLabel').textContent = cfg.dualSubtitles
        ? primaryCode.toUpperCase() + ' + ' + nativeCode.toUpperCase() + ' • ' + t('dualTrack')
        : primaryCode.toUpperCase() + ' • ' + t('singleTrack');
      document.getElementById('previewModeBadge').textContent = cfg.dualSubtitles
        ? t('dualImmersion')
        : t('standardSrt');

      const langNames = cfg.languages.length
        ? cfg.languages.map((c) => (langByCode.get(c) ? langByCode.get(c).name : c)).join(', ')
        : '—';
      const aiSummary =
        cfg.aiMode === 'off'
          ? t('aiModeOff')
          : t('summaryBuiltIn') + ' (' + cfg.aiMode + ')';
      const dualSummary = cfg.dualSubtitles
        ? '<div class="summary-item"><span>' + t('summaryDualRef') + '</span><strong>' + (langByCode.get(cfg.dualSubtitlesNativeLang) ? langByCode.get(cfg.dualSubtitlesNativeLang).name : cfg.dualSubtitlesNativeLang) + '</strong></div>'
        : '';
      summaryBar.innerHTML =
        '<div class="summary-item"><span>' + t('summaryLanguages') + '</span><strong>' + langNames + '</strong></div>' +
        '<div class="summary-item"><span>' + t('summarySources') + '</span><strong>' + cfg.providers.length + ' ' + t('summaryActive') + '</strong></div>' +
        '<div class="summary-item"><span>' + t('summaryAiFallback') + '</span><strong>' + aiSummary + '</strong></div>' +
        dualSummary;
    }

    function hasSameLangDualConflict() {
      if (!dualSubtitles.checked || selectedLangs.size === 0) return false;
      const nativeCode = dualSubtitlesNativeLang.value || 'eng';
      return Array.from(selectedLangs).every((l) => l === nativeCode);
    }

    function getMissingRequiredItems() {
      const missing = [];
      if (selectedLangs.size === 0) {
        missing.push({
          cardId: 'langCard',
          noteId: 'langRequiredNote',
          label: t('missingLang'),
          jumpLabel: t('goToLangs')
        });
      }
      if (!provWyzie.checked && !provOs.checked && !provSubdl.checked) {
        missing.push({
          cardId: 'providersCard',
          noteId: 'providersRequiredNote',
          label: t('missingProvider'),
          jumpLabel: t('goToProviders')
        });
      }
      if (hasSameLangDualConflict()) {
        missing.push({
          cardId: 'dualCard',
          noteId: 'dualSameLangNote',
          label: t('missingDualSameLang'),
          jumpLabel: t('goToDual')
        });
      }
      return missing;
    }

    function clearValidationUI() {
      const banner = document.getElementById('installValidationError');
      if (banner) {
        banner.classList.remove('visible');
        banner.innerHTML = '';
      }
      ['langCard', 'providersCard', 'dualCard'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('card-error');
      });
      ['langRequiredNote', 'providersRequiredNote'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.classList.remove('visible');
      });
      const dualSameLangNote = document.getElementById('dualSameLangNote');
      if (dualSameLangNote) {
        dualSameLangNote.classList.toggle('visible', hasSameLangDualConflict());
      }
      langCountBadge.classList.remove('badge-count-error');
    }

    function showMissingRequiredUI(missing) {
      const banner = document.getElementById('installValidationError');
      if (banner) {
        banner.innerHTML = '';
        const title = document.createElement('strong');
        title.textContent = t('missingTitle');
        banner.appendChild(title);

        const list = document.createElement('ul');
        missing.forEach((item) => {
          const li = document.createElement('li');
          li.textContent = item.label;
          list.appendChild(li);
        });
        banner.appendChild(list);

        const first = missing[0];
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'validation-jump';
        jumpBtn.textContent = first.jumpLabel;
        jumpBtn.addEventListener('click', () => {
          const targetCard = document.getElementById(first.cardId);
          if (targetCard) targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        });
        banner.appendChild(jumpBtn);
        banner.classList.add('visible');
      }

      missing.forEach((item) => {
        const card = document.getElementById(item.cardId);
        if (card) {
          card.classList.remove('card-error');
          void card.offsetWidth;
          card.classList.add('card-error');
        }
        const note = document.getElementById(item.noteId);
        if (note) {
          note.textContent = item.label;
          note.classList.add('visible');
        }
      });

      if (selectedLangs.size === 0) {
        langCountBadge.classList.add('badge-count-error');
        langCountBadge.textContent = t('requiredZero');
        renderChips();
      }

      const firstCard = document.getElementById(missing[0].cardId);
      if (firstCard) firstCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function requireSelectedLanguage(e) {
      const missing = getMissingRequiredItems();
      if (missing.length === 0) {
        clearValidationUI();
        return true;
      }
      if (e && e.preventDefault) e.preventDefault();
      showMissingRequiredUI(missing);
      return false;
    }

    function updateLinks() {
      renderChips();
      const cfg = buildCurrentConfig();
      syncVisualStates(cfg);

      const missing = getMissingRequiredItems();
      if (missing.length === 0) {
        clearValidationUI();
      } else {
        // Keep active field errors cleared individually when user fixes one item
        if (selectedLangs.size > 0) {
          document.getElementById('langCard')?.classList.remove('card-error');
          document.getElementById('langRequiredNote')?.classList.remove('visible');
          langCountBadge.classList.remove('badge-count-error');
        }
        if (provWyzie.checked || provOs.checked || provSubdl.checked) {
          document.getElementById('providersCard')?.classList.remove('card-error');
          document.getElementById('providersRequiredNote')?.classList.remove('visible');
        }
      }

      const installBtn = document.getElementById('installBtn');
      const webInstallBtn = document.getElementById('webInstallBtn');
      const nuvioInstallBtn = document.getElementById('nuvioInstallBtn');
      const copyBtn = document.getElementById('copyBtn');
      if (missing.length > 0) {
        document.getElementById('manifestUrlBox').textContent = missing.map((m) => m.label).join(' • ');
        installBtn.href = '#';
        webInstallBtn.href = '#';
        if (nuvioInstallBtn) nuvioInstallBtn.href = '#';
        installBtn.style.opacity = '0.5';
        webInstallBtn.style.opacity = '0.5';
        if (nuvioInstallBtn) nuvioInstallBtn.style.opacity = '0.5';
        copyBtn.style.opacity = '0.5';
        return;
      }

      installBtn.style.opacity = '';
      webInstallBtn.style.opacity = '';
      if (nuvioInstallBtn) nuvioInstallBtn.style.opacity = '';
      copyBtn.style.opacity = '';
      const encoded = toBase64Url(JSON.stringify(cfg));
      const origin = window.location.origin || BASE_URL;
      const manifestUrl = origin + '/' + encoded + '/manifest.json';
      const stremioUrl = manifestUrl.replace(/^https?:\\/\\//i, 'stremio://');
      const nuvioUrl = manifestUrl.replace(/^https?:\\/\\//i, 'nuvio://');
      const webUrl = 'https://web.stremio.com/#/addons?addon=' + encodeURIComponent(manifestUrl);

      document.getElementById('manifestUrlBox').textContent = manifestUrl;
      installBtn.href = stremioUrl;
      webInstallBtn.href = webUrl;
      if (nuvioInstallBtn) nuvioInstallBtn.href = nuvioUrl;
    }

    let activeStarHeadlineKey = null;

    function trackInstallClick(method) {
      const url = '/go/install?method=' + encodeURIComponent(method);
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          if (navigator.sendBeacon(url)) return;
        } catch (_e) {}
      }
      if (typeof fetch === 'function') {
        try {
          fetch(url, { method: 'POST', keepalive: true }).catch(() => {});
        } catch (_e) {}
      }
    }

    function revealStarCallout(headlineKey, src) {
      const card = document.getElementById('starCalloutCard');
      const preRow = document.getElementById('preInstallStarRow');
      const headline = document.getElementById('starCalloutHeadline');
      const starBtn = document.getElementById('starCalloutBtn');
      activeStarHeadlineKey = headlineKey || 'readyHeadline';
      if (headline) headline.textContent = t(activeStarHeadlineKey);
      if (starBtn && src) starBtn.href = '/go/star?src=' + encodeURIComponent(src);
      if (preRow) preRow.style.display = 'none';
      if (card) card.classList.add('visible');
    }

    document.getElementById('installBtn').addEventListener('click', (e) => {
      if (!requireSelectedLanguage(e)) return;
      trackInstallClick('stremio');
      revealStarCallout('openingStremio', 'post');
    });

    document.getElementById('webInstallBtn').addEventListener('click', (e) => {
      if (!requireSelectedLanguage(e)) return;
      trackInstallClick('web');
      revealStarCallout('openedStremioWeb', 'post');
    });

    document.getElementById('nuvioInstallBtn')?.addEventListener('click', (e) => {
      if (!requireSelectedLanguage(e)) return;
      trackInstallClick('nuvio');
      revealStarCallout('openingNuvio', 'post');
    });

    document.getElementById('copyBtn').addEventListener('click', async (e) => {
      if (!requireSelectedLanguage(e)) return;
      const text = document.getElementById('manifestUrlBox').textContent;
      let copied = false;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
          await navigator.clipboard.writeText(text);
          copied = true;
        } catch (_e) {}
      }
      if (!copied) {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          copied = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch (_e) {}
      }
      if (!copied) return;
      trackInstallClick('copy');
      const btn = document.getElementById('copyBtn');
      btn.textContent = t('copied');
      revealStarCallout('manifestCopied', 'post');
      setTimeout(() => (btn.textContent = t('copyManifest')), 1500);
    });

    if (hasEncodedUrlToken) {
      revealStarCallout('returningHeadline', 'returning');
    }

    applyUiLanguage(currentUiLang);
  </script>
</body>
</html>`;
}
