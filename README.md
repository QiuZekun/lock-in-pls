<div align="center">
  <img src="./public/icon/128.png" width="84" height="84" alt="lock-in-pls icon" />
  <h1>lock-in-pls</h1>
  <p><strong>Intent-based AI focus extension for Chrome — gentle course correction without blunt site blocking.</strong></p>
  <p>
    <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
  </p>
  <p>
    <a href="https://chromewebstore.google.com/detail/lock-in-pls/oppmkepfbnlklgjgjghkakpjineabhho">
      <img src="https://img.shields.io/badge/Chrome%20Web%20Store-Install%20Now-10B981?logo=googlechrome&logoColor=white" alt="Install on Chrome Web Store" />
    </a>
    <a href="https://github.com/QiuZekun/lock-in-pls/releases/latest">
      <img src="https://img.shields.io/github/v/release/QiuZekun/lock-in-pls?color=0ea5e9&label=Release" alt="Latest Release" />
    </a>
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
    </a>
    <img src="https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4" alt="Manifest V3" />
    <a href="./PRIVACY.md">
      <img src="https://img.shields.io/badge/Privacy-Local--First%20%26%20BYOK-10B981" alt="Privacy Local-First & BYOK" />
    </a>
  </p>
</div>

---

## Why `lock-in-pls`?

Traditional website blockers are all-or-nothing: block YouTube, Bilibili, or X, and you also block the coding tutorials, conference talks, and technical threads you actually need. Leave them unblocked, and one recommendation sidebar turns a 5-minute lookup into a 40-minute scroll.

**`lock-in-pls` judges relevance by your current intent, not by static domain blacklists.**

Tell it what you're locking in on (e.g., *"Debug React hydration issue"* or *"Watch Rust ownership tutorial"*). Using your own OpenAI-compatible LLM API (BYOK), it lets on-topic videos and threads right through, gives you breathing room while searching, and gently pulls you back when you drift into unrelated rabbit holes — then lets you wrap up with a one-line takeaway exported straight to **Obsidian Markdown**.

---

## Key Features

- **Always-On 3-State Ambient Pill & 0.5s Quick Lock**
  - Stays gently visible across **`Idle`**, **`Focusing`**, and **`Leisure`** states on normal pages (configurable in Settings to *Focus Only*), helping catch *"productive procrastination"* (e.g., drifting from Moodle slides to a GitHub side project) before you forget to lock in.
  - Clicking the pill opens the intent card with a **local current-page title chip** (zero API cost) for 0.5-second locking, supports collapsing into a **14px dot** and dragging to any screen corner (synced across tabs), and **auto-hides during fullscreen video/slides**.
- **Intent-First Focus & Flexible Timing**
  - Start or switch focus anytime via the ambient pill, Popup, shortcut **`Alt+Shift+L`** (`⌥⇧L` on macOS), high-risk site entry gate, or a **browser startup / macOS zero-window reopen prompt** (`First Web Page` / `Dedicated Startup Page` / `Off`, without hijacking `Cmd+T` New Tab).
  - Supports **Unlimited**, **15 / 30 / 60 min**, or **custom focus durations (1–480 min)**, plus guilt-free **Leisure Mode** (**15 / 30 min**, **Until End of Day**, or custom **1–720 min**).
- **3-Layer Semantic Funnel (Fast, Cheap & Fail-Open)**
  1. **Layer 1 — Privacy Passthrough**: Banking, email, SSO/login, payment, `localhost`, private LAN, and custom rules are skipped with **zero text read, zero upload, zero UI injection**.
  2. **Layer 2 — Local Fast Path**: URL normalization cache, session whitelist, **45s search/homepage grace period** (auto-extended while typing), and **60s viewport-only feed recheck**.
  3. **Layer 3 — BYOK Semantic Judge**: Sends only your intent, page title, sanitized URL, and ≤480 chars of visible content to your own LLM API with a strict **5s Fail-Open timeout** (network/API errors never block your browsing).
- **Searchable Portal vs. Immersive Feed Routing**
  - Searchable portals (e.g., YouTube, Bilibili, X, Xiaohongshu, Zhihu homepages) allow a **one-time refresh back to search** on first drift, then strictly exit if you keep scrolling.
  - Pure short-video scroll feeds (e.g., Douyin, TikTok, YouTube Shorts) enforce **zero grace** and strict exit.
- **Progressive Pull-Back & Smart Fallback**
  - First drift triggers a subtle **30s Soft Nudge** in the top-right corner (pauses when switching tabs).
  - Ignoring the nudge or drifting twice in a row raises a **Fullscreen Frosted Shield** that auto-pauses host `<video>` / `<audio>` and offers **Back to Work**, **This Page Counts**, **Snooze 2m**, or inline **Switch Intent**.
  - **Smart Fallback** remembers the page where you started focusing as your initial anchor, returning to your previous on-track page or jumping straight back to your on-track tab (closing the distraction tab).
- **20-Word Wrap-Up & Obsidian Markdown Export**
  - Finishing a session pops a lightweight wrap-up card with your visited on-track links pre-selected.
  - Jot down a one-line conclusion and **one-click copy Markdown** or **download `.md`**, with local history (up to 100 sessions) accessible right in the Popup.
- **Isolated Shadow DOM UI**
  - Clean obsidian & emerald dark theme isolated in Shadow DOM (`html` root anchor for SSR/SPA stability), draggable corner-snapping status pill, and full keyboard event isolation so typing never triggers host site hotkeys.

---

## Quick Install

### Option 1: Install from Chrome Web Store (Recommended)

1. Open [**lock-in-pls on Chrome Web Store**](https://chromewebstore.google.com/detail/lock-in-pls/oppmkepfbnlklgjgjghkakpjineabhho) and click **Add to Chrome** (works on Chrome, Arc, Edge, and Brave).
2. Click the `lock-in-pls` toolbar icon → **Settings** → enter your OpenAI-compatible API Base URL, API Key, and Model → click **Test Connection** and **Save**.

> **Supported BYOK Providers**: Built-in presets for **OpenAI**, **Gemini (OpenAI-compatible)**, **DeepSeek**, **OpenRouter**, or any custom OpenAI-compatible `/chat/completions` endpoint (including local Ollama / vLLM proxies).

### Option 2: Install Pre-Built Release ZIP

1. Download the latest **`lock-in-pls-x.y.z-chrome.zip`** from [**GitHub Releases**](https://github.com/QiuZekun/lock-in-pls/releases/latest).
2. Unzip the archive to a permanent folder on your computer.
3. Open `chrome://extensions/` → enable **Developer mode** (top right) → click **Load unpacked** → select the unzipped folder.

### Option 3: Build from Source

Requires **Node.js ≥ 20** and **pnpm**.

```bash
git clone https://github.com/QiuZekun/lock-in-pls.git
cd lock-in-pls
pnpm install
pnpm build
```

Then load `.output/chrome-mv3/` as an unpacked extension in `chrome://extensions/`.

---

## Privacy First

- **Zero Backend**: No servers, no accounts, no analytics, no telemetry.
- **Local-First Storage**: Settings, API keys, and wrap-up logs stay exclusively in `chrome.storage.local`.
- **Minimal Payload**: Sensitive URL parameters (`token`, `key`, `secret`, `password`, etc.) are stripped before calling your configured LLM endpoint.
- Read the full bilingual privacy policy in [**PRIVACY.md**](./PRIVACY.md).

---

## Development

| Command | Description |
| --- | --- |
| `pnpm dev` | Start WXT development server with HMR |
| `pnpm typecheck` | Run TypeScript type checks (`tsc --noEmit`) |
| `pnpm test` | Run Vitest unit & UI interaction test suite |
| `pnpm build` | Build production Chrome MV3 bundle to `.output/chrome-mv3/` |
| `pnpm zip` | Package Chrome Web Store / Release zip to `.output/` |

**Tech Stack**: [WXT](https://wxt.dev/) · React 19 · TypeScript · Tailwind CSS v4 · Vitest · Chrome Manifest V3

---

## Project Docs & License

- Product Specification: [docs/PRD.md](./docs/PRD.md)
- Implementation Roadmap: [docs/PLAN.md](./docs/PLAN.md)
- Privacy Policy: [PRIVACY.md](./PRIVACY.md)
- License: [MIT](./LICENSE)
