# Privacy Policy / 隐私政策

[English](#english) · [简体中文](#简体中文)

*Last updated: December 2026*

---

## English

**lock-in-pls** is a local-first, open-source Chrome extension. We operate **no backend servers**, collect **no analytics or telemetry**, and never sell, rent, or share user data.

### 1. Data Stored Locally in Your Browser

All configuration and history are stored locally using Chrome's `chrome.storage.local` (and ephemeral retry state in `chrome.storage.session`):

- Your BYOK (Bring Your Own Key) API configuration (`baseUrl`, `apiKey`, `model`)
- Preferences (grace period, feed recheck interval, soft nudge duration, snooze duration, startup prompt mode, status pill corner, wrap-up toggle)
- High-risk site rules and custom privacy passthrough rules
- Active focus/leisure session state and recent intents (up to 5)
- Local session wrap-up logs (up to 100 entries)

This data never leaves your device unless you manually export Markdown notes or send a focus-relevance check to your own configured LLM endpoint (described below). Uninstalling the extension deletes all locally stored data.

### 2. Data Sent to Your Configured AI Provider (BYOK)

`lock-in-pls` only sends a semantic relevance check when **all** of the following are true:

1. Focus Mode is actively running;
2. The current page does **not** match any Layer 1 built-in or custom privacy passthrough rule;
3. The page is not already resolved locally via cache, whitelist, or active snooze.

When a check runs, the extension sends an HTTPS request **directly from your browser to the OpenAI-compatible API endpoint you configured** (e.g., OpenAI, Gemini OpenAI-compatible API, DeepSeek, OpenRouter, or a self-hosted model). The request payload is strictly minimized to:

- Your stated focus intent for the current session
- The page title
- A **sanitized URL** (embedded credentials and sensitive query parameters such as `token`, `key`, `secret`, `password`, `auth`, `session`, `code`, `ticket` are stripped)
- A short, read-only text snippet of up to **~480 characters** extracted from the main content or current viewport

Data sent to your chosen AI provider is governed solely by that provider's own privacy policy and terms of service.

### 3. Layer 1 Privacy Passthrough (Zero Read, Zero Upload)

During Focus Mode, `lock-in-pls` immediately skips content extraction, performs zero network requests, and injects no UI on:

- Browser internal and local file URLs (`chrome://`, `edge://`, `about:`, `chrome-extension://`, `file://`, `devtools://`, etc.)
- `localhost`, loopback addresses, `.local` / `.lan` / `.internal` hosts, and private IPv4 ranges (`10.*`, `192.168.*`, `172.16.0.0/12`)
- Built-in email, banking, payment, and SSO domains (e.g., Gmail, Outlook, QQ/163 Mail, Proton Mail, Alipay, WeChat Pay, Stripe, PayPal, major banks, Google/Microsoft/Apple ID login)
- Authentication subdomains (`login.*`, `auth.*`, `sso.*`, `oauth*`) and sensitive paths (`/login`, `/signin`, `/oauth`, `/authorize`, `/checkout`, `/payment`)
- Any additional domains or rules you add in Settings

### 4. Browser Permissions Explained

| Permission | Purpose |
| --- | --- |
| `storage` | Persist settings, session state, and local wrap-up logs in your browser. |
| `tabs` | Track active tab transitions and support "Back to Work" smart fallback (returning to a prior on-track tab or going back in history). |
| `webNavigation` | Detect single-page application (SPA) route changes accurately on sites like YouTube, Bilibili, and X. |
| `alarms` | Drive reliable Manifest V3 timers for focus sessions, leisure mode, and per-tab snooze across service worker hibernation. |
| `http://*/*`, `https://*/*` | Extract minimal visible page snippets during active focus sessions, render isolated Shadow DOM overlays, and call your configured LLM API endpoint. |

### 5. Contact

`lock-in-pls` is fully open source. If you have questions or privacy concerns, please open an issue at:
https://github.com/QiuZekun/lock-in-pls/issues

---

## 简体中文

**lock-in-pls** 是一款本地优先（Local-first）的开源 Chrome 扩展。我们**不搭建任何后端服务器**，不接入任何统计埋点或第三方追踪，也绝不收集、出售或共享你的任何数据。

### 1. 仅保存在本地浏览器中的数据

所有设置与记录均保存在你本地浏览器的 `chrome.storage.local` 中（冷启动重试计数临时保存在 `chrome.storage.session`）：

- 你自行填写的 BYOK API 配置（`Base URL`、`API Key`、`Model`）
- 个人偏好设置（搜索宽限期、信息流重检间隔、软提醒时长、再看一会儿时长、开机询问模式、状态条停靠角落、收尾开关）
- 高危站点规则与自定义隐私直通规则
- 当前专注/休闲会话状态与最近意图（最多保留 5 条）
- 本地专注收尾记录（最多保留 100 条）

除你主动导出 Markdown 笔记或专注期间向你自配的 LLM 接口发起语义判定外，上述数据不会离开你的设备。卸载扩展即可彻底清除所有本地数据。

### 2. 发送给自配 AI 服务商的数据（BYOK）

仅当**同时满足**以下全部条件时，扩展才会发起一次语义判定请求：

1. 当前正处于**专注模式（Focusing）**；
2. 当前页面**未命中** Layer 1 内置或自定义隐私直通规则；
3. 当前页面未命中本地缓存、白名单或暂缓（Snooze）状态。

满足条件时，请求会**直接从你的浏览器发往你在设置页填写的 OpenAI 兼容接口**（如 OpenAI、Gemini OpenAI 兼容接口、DeepSeek、OpenRouter 或你自托管的模型服务）。发送内容严格最小化，仅包含：

- 你当前输入的专注意图
- 页面标题
- **脱敏后的 URL**（自动剥离 URL 中的凭据及 `token`、`key`、`secret`、`password`、`auth`、`session`、`code`、`ticket` 等敏感查询参数）
- 从页面主体或当前视口只读抽取的**最多约 480 字**可见文本片段

发往第三方或自托管 AI 服务商的数据遵循你所选服务商自身的隐私政策。

### 3. Layer 1 隐私直通保护（零读取、零上传）

在专注模式下，命中以下任意规则的页面会立刻跳过正文读取、不发起任何网络请求、且不注入任何悬浮 UI：

- 浏览器内部页面与本地文件（`chrome://`、`edge://`、`about:`、`chrome-extension://`、`file://`、`devtools://` 等）
- `localhost`、回环地址、`.local` / `.lan` / `.internal` 及私有局域网 IPv4 网段（`10.*`、`192.168.*`、`172.16.0.0/12`）
- 内置邮箱、网银、支付与统一登录域名（如 Gmail、Outlook、QQ/网易邮箱、Proton Mail、支付宝、微信支付、Stripe、PayPal、主流银行及 Google / Microsoft / Apple 账号登录页）
- 鉴权子域名（`login.*`、`auth.*`、`sso.*`、`oauth*`）及敏感路径（`/login`、`/signin`、`/oauth`、`/authorize`、`/checkout`、`/payment`）
- 你在设置页自行添加的自定义隐私规则

### 4. 扩展权限说明

| 权限 | 用途 |
| --- | --- |
| `storage` | 在本地浏览器中保存配置、会话状态与专注收尾历史记录。 |
| `tabs` | 感知标签页切换，并支持点击「回到正事」时智能切回原正事标签页或执行历史回退。 |
| `webNavigation` | 准确监听 YouTube、B 站、X 等单页应用（SPA）的路由跳转。 |
| `alarms` | 在 Manifest V3 Service Worker 休眠机制下可靠驱动专注计时、纯休闲定时与单标签暂缓（Snooze）。 |
| `http://*/*`、`https://*/*` | 在专注期间抽取当前页面的极短可见文本、在 Shadow DOM 中渲染悬浮提示与遮罩，并直连你自行配置的 LLM 接口。 |

### 5. 联系方式

`lock-in-pls` 完全开源透明。如有任何隐私相关问题或建议，欢迎在 GitHub Issues 提出：
https://github.com/QiuZekun/lock-in-pls/issues
