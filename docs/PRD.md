# lock-in-pls — 产品需求文档（PRD）

| 属性 | 内容 |
| :--- | :--- |
| **产品名称** | `lock-in-pls` |
| **文档版本** | v1.0（MVP 正式版） |
| **目标平台** | Chromium 系桌面浏览器（Chrome / Arc / Edge，Manifest V3） |
| **技术架构** | WXT + React + TypeScript + Tailwind CSS（Shadow DOM UI 隔离） |
| **模型接入** | BYOK（自带 OpenAI 兼容 API Base URL + API Key） |

---

## 1. 产品背景与定位

### 1.1 痛点与洞察
传统网页拦截插件（如 StayFocusd、Cold Turkey）采用**按域名一刀切**的粗暴策略，但现代知识工作者的真实场景是高度混合的：
- 去 **B 站 / YouTube** 查电路仿真或代码报错教程，却顺手点进了右侧的推荐娱乐视频；
- 去 **X / 小红书** 检索某个技术工具或行业情报，却不知不觉陷入了首页瀑布流；
- 晚上结束工作后只想在 B 站纯粹放松 20 分钟，却被死板的拦截规则逼着关闭或卸载插件。

### 1.2 产品定位
**`lock-in-pls` 是一款基于「意图 + 页面语义」的 AI 专注浏览器扩展**。它将上网行为从「被动刷」拉回「主动模式」：不盲目封禁网站，而是结合用户本次声明的**任务意图**与**当前页面语义**动态判断是否跑偏；在确认跑偏时以「温和提醒 → 遮罩拉回 → 智能回退」渐进介入，并在任务结束时帮助用户沉淀一句话结论与参考资料。

### 1.3 四大核心设计原则
1. **宁漏勿杀（Fail-Open）**：模型判定为 `uncertain`、请求超时、API 报错或断网时，**一律默认放行**，绝不阻断正常查资料。
2. **隐私最小化**：网银、支付、邮箱、登录授权页与本地开发地址零读取、零上传；普通页面仅抽取最小必要文本片段（URL + 标题 + 300–500 字正文）。
3. **有出口的克制**：未开启专注时访问高危站支持一键选择「纯休闲放行」，避免工具变成令人反感的监工。
4. **隔离不入侵**：所有注入网页的组件均运行在 Shadow DOM 内，视觉克制、不破坏原网页布局、不被宿主 CSS 污染。

### 1.4 V1 明确不做（Non-Goals）
- 不做独立浏览器或移动端应用，仅做桌面端 MV3 扩展。
- 不做账号体系、付费订阅（Plan）系统、后端代理服务和云端同步；V1 的 AI 判定完全由用户自填 API（BYOK）驱动，全部配置与记录保存在 `chrome.storage.local`。
- 不上传完整网页 DOM、HTML 源码或页面截图到云端。
- 不做复杂的番茄钟统计报表、排行榜或游戏化养成系统。

### 1.5 后续演进预留（V2+ Roadmap）
- **可选托管订阅 Plan**：V1 聚焦 BYOK 自用与核心体验验证；后续若面向更广泛用户发布，可在保留免费 BYOK 入口的同时，新增付费订阅 Plan（官方托管 AI 判定额度、免配置 API Key）。
- **V1 架构低成本预留**：AI 判定客户端统一封装在极简 Provider 接口之后（`api.mode = 'byok'`），V1 零额外复杂度，未来接入托管订阅代理时无需改动检测引擎与页面 UI。

---

## 2. 全局状态机与触发机制

扩展在任意时刻处于以下 **3 种全局模式** 之一，所有状态持久化存储在浏览器本地（兼容 MV3 Service Worker 休眠恢复）：

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> focusing : 手动开启专注 / 高危站卡片填意图
    idle --> leisure : 高危站卡片选「纯休闲 15/30 分钟」
    focusing --> idle : 点击完成任务 / 倒计时结束(收尾后) / 主动放弃
    leisure --> idle : 休闲倒计时结束 / 手动提前结束休闲
    leisure --> focusing : 用户在 Popup 主动开启专注
```

| 全局状态 | 核心行为 | 页面注入与 AI 检测 |
| :--- | :--- | :--- |
| **`idle`（空闲态）** | 默认状态。普通网站完全不打扰；打开**高危站点**时弹出轻量「意图声明卡片」，提供「填写意图开启专注」或「纯休闲（15 分钟 / 30 分钟 / 今日结束前 / 自定义）」双出口。 | 仅在高危站展示一次意图声明卡片；**不调用 AI**。 |
| **`focusing`（专注中）** | 持有当前 `intent`、开始时间、可选倒计时（预设或自定义 1–480 分钟）、本次 `on_track` 参考链接列表与临时白名单。 | 全站（隐私直通层除外）按三层漏斗执行检测；页面角落常驻极简状态条。 |
| **`leisure`（休闲放行）** | 用户明确表示当前在休息娱乐，持有剩余休闲时长（15 / 30 分钟、自定义 1–720 分钟或本地次日 `00:00` 到期的「今日结束前」）。到点通过 `chrome.alarms` 自动回到 `idle`。 | 期间访问任何高危站点均**不弹窗、不检测、不提醒**；仅在扩展图标角标显示轻微休闲状态。 |

---

## 3. 核心流程与功能规格

### 3.1 FR-1｜声明意图与常驻状态条

#### 触发入口
1. 点击浏览器工具栏扩展图标（Popup）手动开启；
2. 触发全局快捷键（默认 `Alt+Shift+L` / Mac `Option+Shift+L`，支持用户在 Chrome 扩展快捷键页自定义）；
3. `idle` 态下访问高危站点（默认内置 `bilibili.com`、`youtube.com`、`x.com`、`twitter.com`、`xiaohongshu.com`、`taobao.com`、`jd.com`、`zhihu.com`、`weibo.com`、`douyin.com`，支持自定义）；
4. **浏览器冷启动与 macOS 零窗口重开主动询问（`chrome.runtime.onStartup` + 零普通窗口恢复，可在设置页自由选择模式）**：
   - 防止刚打开浏览器（或在 macOS 上关闭所有普通窗口后未 `Cmd+Q`、再次从 Dock 新开普通窗口进入会话）顺手浏览而忘记开启专注。支持用户在设置页三选一：
     - **`first_web_page`（默认，零侵入新标签页）**：浏览器冷启动（或 macOS 普通窗口归零后重新新建普通窗口）处于 `idle` 态时标记 `pendingStartupPrompt = true`；若当前活动 Tab 已是普通非隐私网页（如开启了「恢复上次会话」）则立即弹出居中毛玻璃意图卡，否则在用户打开任意**首个普通网页**（不限于高危站）时立即弹出；
     - **`startup_page`（开机即弹，不劫持 `Cmd+T`）**：浏览器刚启动（或 macOS 普通窗口归零后重新新建普通窗口）处于 `idle` 态时，自动打开一次内置的轻量毛玻璃「开机意图询问页」，表态后自动切回/关闭，**绝不劫持平时按 `Cmd+T` 的原生新标签页**；
     - **`off`（关闭）**：浏览器启动或重开窗口时不主动弹窗。
   - **显式表态防误触关闭**：开机询问卡片（`source === 'startup'`）隐藏右上角 `×` 并禁用点击遮罩空白、`Esc` 或 `⌥⇧L` 直接关闭（误触时温和轻抖引导并将焦点拉回输入框）；卡片提供「填写意图开启专注」「纯休闲（15 分钟 / 30 分钟 / 今日结束前 / 自定义）」与底部显式弱化按钮「这次先跳过」三出口，用户主动点击任一出口即清零本次启动标记，直到下次冷启动或零窗口重开前不再重复打扰。

#### 意图声明卡片（Shadow DOM 居中/轻量浮卡）
- **当前页标题 0.5 秒快选芯片（v1.1）**：在普通网页打开开始专注卡片时（含点击常驻胶囊、快捷键、高危站门禁与 `first_web_page` 开机询问），纯本地清洗当前页 `document.title`（去除 `- YouTube` / `_哔哩哔哩` / `| Moodle` 等常见站点后缀并裁剪至适中长度，零 API 消耗），提供置顶快捷芯片（如 `当前页：CS101 Week 5 Slides`），点击一键填入并可立即开启专注。
- **高频意图快选**：展示最近使用过的 5 条历史意图 + 可自定义的常用预设标签（如「查技术报错」「写代码查文档」「看课程视频」），支持一键填入。
- **自定义输入框**：单行文本输入（自动聚焦），支持直接按 `Enter` 开始专注（例：「看 Moodle 课件」）。
- **倒计时选择（可选）**：`不限时（默认）` / `15 分钟` / `30 分钟` / `60 分钟` / **`自定义`（行内输入 `1`–`480` 分钟，支持直接按 `Enter` 开启专注）**。
- **休闲出口（在 `high_risk_idle`、`startup` 及点击常驻胶囊 `pill` 唤起时显示）**：底部弱化选项 **`15 分钟`**、**`30 分钟`**、**`今日结束前`（至本地次日 `00:00:00` 自动恢复）**、**`自定义`（行内输入 `1`–`720` 分钟）**，确认后立即进入 `leisure` 模式并关闭卡片。

#### 页面常驻极简状态条（Always-on Floating Status Pill，v1.1 升级）
- **显示策略（可配置，默认始终常驻）**：
  - **`always_on`（默认推荐）**：在所有**非 Layer 1 隐私直通**的普通网页上，无论当前处于 `idle`、`focusing` 还是 `leisure` 模式均常驻显示（旨在提供温和环境锚点，防范在 Moodle、GitHub 等非娱乐站间发生“建设性拖延”）；
  - **`focus_only`**：仅在 `focusing` 态显示（可在设置页自由切换）；
  - **严格隐私与全屏避让**：命中 Layer 1 隐私直通规则时强制**零注入**；网页进入全屏播放（如全屏视频、全屏 PPT，监听 `fullscreenchange` / `webkitfullscreenchange`）时**自动隐藏**，退出全屏立即恢复；居中弹窗（`IntentCard` / `WrapUpModal` / `FullscreenShield`）展示期间自动避让。
- **拖拽停靠与折叠持久化**：高度约 28–32px，支持自由拖拽四角吸附（`pillCorner`）与一键收起为 14px 极简状态圆点（`pillCollapsed`），两个偏好均经后台持久化并跨 Tab 实时同步。
- **三态展示与交互**：
  1. **`idle`（空闲未锁定态）**：柔和暗色胶囊 + 弱琥珀指示点，文案 **`未锁定意图`**（悬停提示 `当前未设定专注意图 · 点击快速锁定或按 ⌥⇧L`）；**单击胶囊直接弹出意图声明卡片（`source: 'pill'`，可随时 `Esc`/点空白关闭）**，右侧提供一键折叠按钮。
  2. **`focusing`（专注态）**：
     - 状态指示点：翡翠绿（`on_track` / 宽限中）、蓝色脉冲（检测中）、琥珀色（`off_track`）、灰色（AI 离线/降级放行）；展示当前意图摘要与实时计时（悬停显示完整意图与最近一次判定理由）。
     - **点击展开微型操作菜单**：切换当前意图（不结束会话，重置判定缓存）、完成任务（触发收尾输出卡片）、结束专注（回到 `idle`）、折叠为圆点。
  3. **`leisure`（纯休闲态）**：柔和低饱和石板蓝指示点，文案 **`休闲中 · 14m`**（或 `休闲 · 今日结束前`），支持实时倒计时归位；**点击展开微型操作菜单**：结束休闲并开启专注（结束休闲并直接弹出意图卡）、返回空闲、折叠为圆点。

---

### 3.2 FR-2｜三层页面检测引擎（含 SPA、搜索宽限与信息流重检）

#### 触发时机
在 `focusing` 态下，以下事件触发页面检测管道（均带 **600–800ms DOM 稳定防抖**，确保 SPA 切换后 `<title>` 与首屏正文已渲染）：
1. **切 Tab 激活**（`chrome.tabs.onActivated`）；
2. **页面加载完成或 SPA 路由变更**（`chrome.webNavigation.onHistoryStateUpdated` + Content Script 监听 `popstate` / URL 变更）；
3. **信息流周期重检**：当用户停留在高危站信息流页面（如 `x.com/home`、`xiaohongshu.com/explore`、`bilibili.com/` 等）且页面处于前台活跃状态，每持续停留或滚动满 **60 秒**，重新采样当前视口可见文本送检一次。

#### 首页分流策略与搜索过渡宽限期（防误杀 + 防刷屏核心机制）
不同高危站点首页的交互性质存在本质差异，系统通过可配置的 **`homePolicy`** 将高危站点首页/信息流分为两类差异化处理（支持在设置页逐站切换）：

1. **`searchable_portal`（可搜索门户首页，默认）**：适用于 `bilibili.com`、`youtube.com`、`x.com`、`twitter.com`、`xiaohongshu.com`、`zhihu.com`、`taobao.com`、`jd.com`、`weibo.com` 等带搜索入口的混合门户首页及搜索结果页。
   - 首次进入时启动 **45 秒搜索宽限期**（状态条显示「搜索过渡中」），宽限期内不触发 AI 判定；聚焦/在搜索框打字自动顺延；
   - 45 秒内点进具体内容详情页 → 宽限期结束并立即执行常规内容检测；
   - 45 秒到期后仍停留在首页/瀑布流 → 结束宽限期，立即触发一次视口文本 AI 检测，并进入 **60 秒周期视口重检**。
2. **`immersive_feed`（纯沉浸刷屏流）**：适用于 `douyin.com`（打开即全屏自动播短视频）及特定纯刷屏子路径（如 `youtube.com/shorts`、`tiktok.com`、`bilibili.com/v/popular` 等）。
   - **不享有首页搜索宽限期**（`grace = 0`，直接进入快速语义检测），避免打开即被短视频流吸走。

#### 三层检测漏斗

##### Layer 1｜隐私直通层（零读取、零上传）
在 Content Script 提取正文前即完成 URL 匹配，命中则直接放行且不注入状态条或仅静默跳过：
- **浏览器内置/本地协议**：`chrome://`、`edge://`、`about:`、`chrome-extension://`、`file://`。
- **本地开发地址**：`localhost`、`127.0.0.1`、`0.0.0.0`、`*.local`、`*.lan` 及局域网 IP（`192.168.*`、`10.*`）。
- **默认敏感服务域名与路径**：
  - 邮箱与办公私密：Gmail、Outlook、QQ 邮箱、163 邮箱、ProtonMail 等；
  - 网银与支付：支付宝、微信支付、Stripe、PayPal、银联及常见商业银行域名；
  - 登录与授权页：`accounts.google.com`、`login.*`、`auth.*`、`sso.*`、`oauth*`，以及路径包含 `/login`、`/signin`、`/oauth`、`/checkout`、`/payment` 的页面。
- 支持用户在设置页自定义增删隐私域名/关键词。

##### Layer 2｜本地缓存层（当前会话级）
- **URL 归一化**：比对前剥离追踪类参数（如 `utm_*`、`spm_id_from`、`vd_source`、`fbclid`、`gclid`、`from`）及纯锚点 hash，保留决定内容的参数（如 `?v=`、`?p=`、`?q=`、`?keyword=`、`?id=`）。
- **命中跳过条件**（不调用 AI，延迟 < 20ms）：
  1. 当前会话已被判 `on_track` 或 `uncertain` 的**非信息流**归一化 URL；
  2. 用户主动点击「这页算正事」加入本次会话临时白名单的 URL；
  3. 处于「再看 2 分钟」Snooze 倒计时内的 Tab/URL。
- **信息流例外**：被标记为「无限滚动信息流」的页面（如 `x.com/home`、`xiaohongshu.com/explore`、`bilibili.com/` 等）**不写入永久通过缓存**，必须受 60 秒周期视口重检约束，防止首屏侥幸通过后无限刷八卦。

##### Layer 3｜AI 语义判定层
- **最小正文提取**：
  - 常规内容页：过滤 `<script>`、`<style>`、`<nav>`、`<footer>`、`aside` 推荐侧栏等噪声节点，优先从 `article` / `main` / 标题区 / 视频简介区提取 **300–500 字**纯文本。
  - 信息流周期重检：提取**当前浏览器视口（Viewport）内可见卡片/帖子**的文本 **300–500 字**，真实反映用户此刻正在看的内容。
  - 传给模型的 Payload 仅包含：`当前意图`、`脱敏后的 URL`、`页面标题`、`页面类型（content / feed / search）`、`300–500 字文本片段`。
- **输出契约（强制 JSON）**：
  ```json
  {
    "status": "on_track | off_track | uncertain",
    "reason": "不超过25字的一句话中文理由"
  }
  ```
- **Prompt 判定口径**：
  - `on_track`：直接服务于当前意图，或属于合理的上下游支撑（如查概念定义、看 API 文档、查报错、在视频站学习对应教程、工具下载页）。
  - `off_track`：明显与意图无关的娱乐消遣、八卦资讯、网购逛街、随机推荐视频/帖子。
  - `uncertain`：信息不足、内容中性或存在合理关联可能。**拿不准必须输出 `uncertain`**。
- **超时与容错（Fail-Open）**：
  - 单次请求超时上限 **5 秒**（目标 P95 < 1.5 秒，推荐使用 Gemini Flash / GPT-4o-mini / DeepSeek-Chat 等低延迟模型，单次约 350–500 tokens）。
  - 遇到网络中断、超时、HTTP 4xx/5xx、API Key 未配置或 JSON 解析失败，一律降级为 `uncertain` 放行，并在状态条以灰色圆点及 hover 提示报错信息，不弹窗打断用户。

---

### 3.3 FR-3｜渐进式拉回与智能回退

#### 阶段 1｜软提醒（Soft Nudge Toast）
- **触发条件**：当前会话首次判 `off_track`（或距上次拉回后首次出现新的跑偏页）。
- **交互表现**：
  - 页面右上角滑出轻量提醒条，**不遮挡页面主体阅读区**。
  - 展示内容：AI 一句话理由 + **30 秒倒计时进度条** + 两个轻量按钮（「回到正事」「这页算正事」）。
  - 若用户在 30 秒内切走 Tab、关闭页面或跳转回 `on_track` 页面，提醒条自动撤回，倒计时取消。

#### 阶段 2｜全屏遮罩拦截（Full-Screen Shield）
- **触发条件（满足任一即弹出）**：
  1. 软提醒 30 秒倒计时归零，用户仍停留在当前 `off_track` 页面；
  2. **连环跑偏**：在软提醒尚未解除或刚离开前一个跑偏页后，连续打开**第 2 个**不同的 `off_track` 页面；
  3. **Snooze 到期**：点击「再看 2 分钟」到期后，用户仍停留在跑偏页面。
- **界面内容**：
  - 毛玻璃半透明全屏遮罩（高 `z-index` 置于 Shadow DOM 顶层），展示：当前专注意图、AI 一句话理由、本次已专注时长。
  - 提供 **3 个明确动作按钮**：
    1. **回到正事（主按钮，支持 `Enter` 触发）—— 首页分流 + 智能回退逻辑**：
       - **特例分流｜`searchable_portal` 门户首页首次拦截（原地刷新重搜）**：
         - 当当前页面属于 `searchable_portal` 类门户首页（如 B 站 / YouTube / 小红书 / 知乎首页）且为**本次会话该首页第 1 次被拦截**时，主按钮文案动态显示为 **「刷新首页去搜正事」**；点击后**不退出/不关闭主页**，而是原地**自动刷新主页 + 滚回顶部 + 重置一次 45s 搜索宽限期（并尝试聚焦站内搜索框）**，把用户从推荐瀑布流拉回搜索起点；
         - **防无限刷新兜底**：同一首页原地刷新重置**最多豁免 1 次**——若刷新后仍在同一首页瀑布流刷超时触发第 2 次拦截，则取消原地刷新豁免，主按钮恢复「回到正事」执行下方严格撤离逻辑；
         - **`immersive_feed`（如抖音网页版、YouTube Shorts）零刷新豁免**：刷新只会换下一条短视频继续刷，始终直接执行下方严格撤离逻辑。
       - **常规严格撤离（情形 A → B → C）**：
         - **发起页初始正事锚点（防首跳回退空白新标签页）**：用户在普通工作/学习页（非 `high_risk_idle` 高危门禁发起、非 Layer 1 隐私页、非门户首页/无限信息流/纯沉浸刷屏流）通过常驻胶囊、快捷键、Popup 或首屏询问卡开启专注时，系统在会话创建当下即刻将该源页面 Tab 登记为初始正事回退锚点（`lastOnTrackTabId` / `tabLastOnTrackUrl` / `tabLastOnTrackAt`，不提前写入 `passedUrlCache` 或 `onTrackRefs`）。即便用户在源页面 700ms 防抖与 AI 判定完成前立刻 `Cmd+T` 新开标签页跑偏，点击「回到正事」也能直接切回原工作页并关闭跑偏新标签页；
         - **情形 A（同 Tab 跑偏）**：若当前 Tab 导航栈中记录过最近一个 `on_track` URL（例如在 B 站看教程视频时同 Tab 点进了右侧推荐视频），则直接在该 Tab 跳转回上一个 `on_track` URL，**不关闭当前 Tab**；
         - **情形 B（跨 Tab 跑偏）**：若当前 Tab 无 `on_track` 历史，但存在其他存活的最近 `on_track` Tab（含上述发起专注的初始正事锚点 Tab），则**切换激活该 `on_track` Tab 并自动关闭当前跑偏 Tab**；
         - **情形 C（尚无正事记录）**：不再跳转令人困惑的独立中转页；优先**回退一级（`chrome.tabs.goBack()`）回到跑偏之前的上一个页面**；若当前 Tab 为新开页面无历史可退，则关闭当前跑偏页（多 Tab 时）或退回浏览器原生新标签页 `chrome://newtab`（仅剩最后 1 个 Tab 时）。
    2. **这页算正事（次按钮）**：将该页归一化 URL 加入本次会话临时白名单，立即撤除遮罩，记入本次 `on_track` 参考列表，并清零连续跑偏计数。
    3. **再看 2 分钟（次按钮）**：通过 `chrome.alarms` 创建 2 分钟定时器并撤除遮罩；到点时若用户仍在该页（或切回该页），直接再次弹出全屏遮罩。

---

### 3.4 FR-4｜收尾输出与 Obsidian 导出（可开关）

- **触发时机**：在 `focusing` 态点击状态条/Popup 中的「完成任务」，或专注倒计时自然归零时弹出（可在设置页开关，默认开启）。
  - **跨休眠/重启防丢失**：若倒计时自然到期时浏览器处于重启/休眠恢复或无可用网页 Tab，系统将过期会话持久化暂存为 `pendingWrapUpSession`，待用户下次打开普通非隐私网页或点开 Popup 时继续弹出收尾卡片；仅在用户提交保存或主动跳过后清除。
- **收尾卡片内容**：
  - 一句话输入框：「用 20 字写下刚才查到了什么 / 结论是什么」（非强制，支持 `Enter` 保存或点「跳过直接结束」）。
  - **自动附带正事链接列表**：列出本次会话判为 `on_track`（及手动标为「这页算正事」）的去重页面列表（标题 + URL，按停留/访问顺序排列，默认全选，支持用户单条取消勾选）。
- **本地存储与导出**：
  - 保存至 `chrome.storage.local` 历史记录（默认保留最近 100 条，可在 Popup「最近记录」随时查看与二次复制）；写入操作必须在存储锁内按 `session.id` **原子去重**，防止多页面并发提交产生重复记录或提前挤掉有效历史。
  - 提交后立即提供两个按钮：**「一键复制 Markdown」** 与 **「下载 `.md` 文件」**（默认文件名 `YYYY-MM-DD-意图关键词.md`），可直接粘贴或拖入 Obsidian Vault。
- **标准 Markdown 输出格式**：
  ```markdown
  ### 2026-12-21 16:30 | 查电路仿真报错（28 分钟）

  **结论**：LTspice 报错 timestep too small 是因为缺少接地参考点，补 GND 后收敛正常。

  **参考链接**：
  - [LTspice Timestep Too Small 解决方法 - 电子工程论坛](https://example.com/ltspice-fix)
  - [电路仿真收敛性调试教程 - Bilibili](https://www.bilibili.com/video/BV1xxxxxx)
  ```

---

### 3.5 FR-5｜Popup 面板与设置页（Options）

#### 工具栏 Popup（紧凑柔和圆角面板）
- 外层保留极小深色呼吸边过渡，包裹带细微高光描边的大圆角主容器，消除浏览器原生直角弹窗外壳的尖锐感。
- **`idle` 态**：意图输入框 + 高频意图标签 + 时长选择（`不限时 / 15m / 30m / 60m / 自定义 1–480 分钟`） + 「开始专注」主按钮；顶部支持查看「最近收尾记录」与进入「设置页」，底部提供统一纯休闲快捷入口（`15 分钟`、`30 分钟`、`今日结束前`、`自定义 1–720 分钟`）。
- **`focusing` 态**：展示当前意图、实时计时器、本次已放行正事数与已拉回次数；操作按钮：「完成任务」「切换意图」「结束专注」。
- **`leisure` 态**：展示休闲剩余倒计时（超过 1 小时显示 `HH:MM:SS`，「今日结束前」模式展示「今日结束前免打扰」标签）；操作按钮：「结束休闲并开启专注」「返回空闲」。

#### 设置页（Options Page）
- **顶部吸顶保存栏**：整页仅在顶部吸顶栏保留**唯一一个「保存配置」按钮**；存在未保存修改（`isDirty`）时，顶部高亮展示琥珀色「有未保存更改」及平台自适应快捷键提示（macOS 显示 `按 ⌘S 也可保存`，Windows/Linux 显示 `按 Ctrl+S 也可保存`）。
1. **AI 模型配置（BYOK）**：
   - 快捷服务商预设下拉（OpenAI / Gemini OpenAI-Compat / DeepSeek / OpenRouter / 自定义）
   - `Base URL`、`API Key`（密码框脱敏展示）、`Model Name`
   - **「测试连接」按钮**：发送一条极简探测请求，实时返回成功耗时（如 `成功 · 640ms`）或具体报错信息（401 Key 无效 / 404 模型名错误 / 网络不通）。
2. **高危站点管理**：管理默认高危域名列表、对应的信息流路径规则（如 `x.com/home`）以及**首页分流策略（`可搜索门户` vs `纯刷屏强拦截`，默认仅 `douyin.com` 为纯刷屏强拦截）**，支持新增、逐站切换策略、删除与恢复默认。
3. **隐私直通管理**：展示内置核心敏感保护说明，并支持自定义添加/移除隐私跳过域名或路径关键词。
4. **行为偏好**：
   - **悬浮胶囊显示模式（v1.1）**（二选一：`始终常驻（默认推荐，空闲/专注/休闲三态全显示）` / `仅专注时显示`）
   - **浏览器启动时询问意图**（三选一：`首次访问网页弹出（默认）` / `启动时打开一次询问页` / `关闭`；附带「预览询问页」沙盒预览按钮，预览态操作绝不改动真实会话状态）
   - 首页/搜索宽限期时长（默认 `45s`）
   - 信息流视口重检周期（默认 `60s`）
   - 软提醒倒计时时长（默认 `30s`）
   - 收尾输出弹窗开关（默认开启）
   - 多开设置页保存时按修改字段增量提交，避免不同设置页相互覆盖；存储写入失败时提示错误并允许重试。

---

## 4. 系统架构与数据模型

### 4.1 架构分层（Manifest V3）
- **Background Service Worker（核心大脑）**：
  - 维护全局状态机、监听 `tabs` / `webNavigation` / `alarms` 事件；
  - 负责 Layer 1 隐私校验、Layer 2 会话缓存与白名单匹配、Layer 3 OpenAI 兼容模型请求（在后台发起，规避网页 CORS 限制）；
  - 调度智能回退（切 Tab / 关闭 Tab / 导航回退）并向 Content Script 广播最新 UI 指令。
- **Content Script + Shadow DOM UI（页面触角）**：
  - 负责 DOM 正文提取（常规正文 / 视口可见文本）、SPA URL 变更监听、搜索框聚焦检测；
  - 通过 WXT `createShadowRootUi` 挂载 React + Tailwind UI（意图卡片、常驻状态条、软提醒、全屏遮罩、收尾卡片）。
- **Extension Pages（Popup / Options）**：
  - 复用同一套 React 组件与类型定义，通过统一消息层与 Background 通信。

### 4.2 核心数据存储结构（`chrome.storage.local`）
为避免 MV3 Service Worker 30 秒闲置回收导致状态丢失，**所有运行时会话态均持久化在 `chrome.storage.local`（或 `storage.session`），定时任务一律使用 `chrome.alarms`**：

```ts
// 1. 用户配置
interface UserSettings {
  api: {
    mode: 'byok';                        // V1 仅实现自填 API；预留未来 'managed_plan' 订阅扩展位
    baseUrl: string;
    apiKey: string;
    model: string;
  };
  highRiskDomains: HighRiskSiteRule[];   // 含 domain、feedPaths 与 homePolicy ('searchable_portal' | 'immersive_feed')
  customPrivacyRules: string[];          // 用户追加的隐私跳过域名/关键词
  presetIntents: string[];               // 自定义高频意图
  recentIntents: string[];               // 最近 5 条使用过的意图
  preferences: {
    gracePeriodSec: number;              // 默认 45
    feedRecheckSec: number;              // 默认 60
    softNudgeSec: number;                // 默认 30
    snoozeSec: number;                   // 默认 120
    enableWrapUp: boolean;               // 默认 true
    pillCorner?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
    pillVisibilityMode?: 'always_on' | 'focus_only'; // 默认 'always_on'（v1.1）
    pillCollapsed?: boolean;             // 默认 false，折叠圆点态跨 Tab 持久化（v1.1）
    startupPromptMode?: 'off' | 'first_web_page' | 'startup_page'; // 默认 'first_web_page'
  };
}

// 2. 当前运行态
interface RuntimeState {
  mode: 'idle' | 'focusing' | 'leisure';
  leisureEndAt?: number;                 // 休闲模式到期时间戳
  leisureLabel?: 'until_end_of_day';     // 今日结束前免打扰标识
  pendingStartupPrompt?: boolean;        // 冷启动待弹出意图询问标记
  pendingWrapUpSession?: SessionState;   // 队首待收尾会话快照（向后兼容，始终等于 pendingWrapUpQueue[0]）
  pendingWrapUpQueue?: SessionState[];   // 持久化待收尾队列（按 session.id 去重、上限 20 条，防连续自然到期覆盖）
  session?: {
    id: string;
    intent: string;
    startedAt: number;
    endAt?: number;                      // 可选倒计时截止时间戳
    consecutiveOffTrackCount: number;    // 连续跑偏计数（>=2 直接全屏遮罩）
    nudgeCount: number;                  // 本次拉回次数
    lastOnTrackTabId?: number;           // 最近一次正事 Tab ID
    tabLastOnTrackUrl: Record<number, string>; // 各 Tab 内最近一个正事 URL（支持同 Tab 回退）
    tabLastOnTrackAt?: Record<number, number>; // 各正事 Tab 最近访问时间戳（原正事 Tab 被关时按最近存活顺序回退）
    passedUrlCache: Record<string, VerdictRecord>; // 非信息流 URL 缓存
    whitelistUrls: string[];             // 用户点「这页算正事」的白名单
    snoozedTabs: Record<number, number>; // tabId -> snooze 到期时间戳
    portalRefreshCountByUrl?: Record<string, number>; // 各门户首页原地刷新重搜已用次数（防无限刷新）
    onTrackRefs: Array<{ title: string; url: string; visitedAt: number }>; // 收尾附带正事链接
  };
}

// 3. 历史收尾记录
interface SessionLog {
  id: string;
  intent: string;
  startedAt: number;
  endedAt: number;
  durationMin: number;
  takeaway: string;                      // 20 字结论
  refs: Array<{ title: string; url: string }>;
  nudgeCount: number;
}
```

### 4.3 权限最小化清单
- `storage`：保存本地配置、会话态与收尾历史。
- `tabs`：读取当前 Tab 标题/URL、切换回正事 Tab、关闭跑偏 Tab。
- `webNavigation`：准确捕获 SPA 路由切换（`onHistoryStateUpdated`）。
- `alarms`：驱动专注倒计时、休闲倒计时、「再看 2 分钟」到期复弹（不受 Service Worker 休眠影响）。
- `host_permissions: ["http://*/*", "https://*/*"]`：仅用于在专注态下于非隐私页面提取前 300–500 字文本、注入 Shadow DOM UI，以及在后台请求用户自定义的 BYOK API 端点。

---

## 5. 非功能需求与体验规范

### 5.1 性能与安全隐私指标

| 维度 | 目标要求 |
| :--- | :--- |
| **本地缓存判定延迟** | Layer 1 / Layer 2 命中时 < 20ms |
| **AI 语义判定延迟** | 搭配 Flash 级模型 P95 < 1.5s；单次硬超时 5s 自动降级放行 |
| **Token 消耗** | 单次判定 Input + Output 控制在 350–600 tokens 以内 |
| **内存与性能开销** | Content Script 仅在需要展示 UI 时挂载 Shadow Root，不影响原页面滚动帧率 |
| **安全与隐私** | 无任何第三方统计/埋点 SDK；API Key 仅明文/脱敏存于用户本机浏览器存储，仅发往用户配置的 `baseUrl` |

### 5.2 UI 视觉与易用性精修基线（先功能闭环，后集中精修）
为保证开发效率与全局视觉一致性，采用 **「先实现全部核心功能（Feature Complete），再集中安排一轮全局 UI 精修与易用性打磨」** 的策略，精修阶段需满足以下体验标准：
1. **品牌图标与设计统一**：补齐 Chrome 工具栏/扩展页所需的多尺寸扩展图标（16 / 32 / 48 / 128px）；统一全部 7 个界面（Popup、Options、IntentCard、StatusPill、SoftNudgeToast、FullscreenShield、WrapUpModal）的色彩、字体层级、柔和圆角、毛玻璃与间距 Token。
2. **克制的微交互动效**：补齐状态条折叠/展开、软提醒滑入与平滑倒计时进度条、全屏遮罩柔和入场、高危门禁误点空白处轻微晃动反馈等微动效，并尊重系统 `prefers-reduced-motion`。
3. **低摩擦易用性打磨**：
   - `StatusPill` 支持拖拽调整并本地记忆停靠角落，避免遮挡部分网页右下角按钮；
   - 完善全键盘流体验（`Enter` 确认、`Esc` 关闭非门禁弹窗、专注态与空闲态按 `⌥⇧L` 智能呼出或二次按键反切收起，并在捕获阶段拦截 macOS 输入框 `Ò` 吞键）；
   - 专注时长支持自定义分钟数（`1–480` 分钟），纯休闲模式支持自定义时长（`1–720` 分钟）与「今日结束前」免打扰；
   - 补齐首次未配置 API Key 时的柔和一次性引导、Options 唯一顶部保存按钮与未保存 `⌘S / Ctrl+S` 提醒及清晰空态展示。
4. **跨站兼容与克制文案**：在深色/浅色主流站点（B 站、YouTube、X、小红书、GitHub、知乎）实测 Shadow DOM 对比度与 `z-index` 层级；全产品文案保持温和、尊重、不爹味的陪伴语气。

---

## 6. MVP 验收标准与端到端测试矩阵

### 6.1 核心验收指标
1. **7 天自用留存**：作者在主力浏览器连续使用满 7 天，无因误杀、卡顿或下班被打扰而主动禁用/卸载的冲动。
2. **极低误杀率**：日常跨站查资料（Google → StackOverflow → GitHub → 博客 → B 站教程）几乎零误杀。
3. **核心闭环达标**：典型跑偏场景（「带着教程意图去 B 站 → 顺手点进推荐娱乐视频」）能在 30 秒内稳定识别并拉回原教程页。
4. **视觉与易用性手感**：拥有完整扩展图标，各页面风格统一，高频操作顺手不挡网页原生交互。

### 6.2 必测端到端场景清单（E2E Checklist）
| 编号 | 场景 | 预期结果 |
| :--- | :--- | :--- |
| **T1** | 闲时休闲出口 | `idle` 态打开 `bilibili.com` → 弹出意图卡片 → 点「纯休闲 15 分钟」→ 15 分钟内刷 B 站/小红书均无任何打扰，到点恢复 `idle`。 |
| **T2** | 搜索过渡宽限期 | 开启专注「查电路仿真教程」→ 打开 `bilibili.com` 首页并在搜索框打字 → 45 秒内不被首页娱乐内容误杀 → 搜出教程点进视频后判 `on_track`。 |
| **T3** | 同 Tab 跑偏智能回退 | 在 B 站教程视频页同 Tab 点击右侧搞笑推荐视频 → 30 秒内弹软提醒 → 倒计时结束弹全屏遮罩 → 点「回到正事」→ 同 Tab 自动退回原教程视频 URL（不关 Tab）。 |
| **T4** | 跨 Tab 连环跑偏 | 在正事 Tab（GitHub）旁新开 Tab 逛淘宝（首次软提醒），接着再新开 Tab 刷微博 → 第 2 个跑偏页直接弹全屏遮罩 → 点「回到正事」→ 切回 GitHub Tab 并关闭微博 Tab。 |
| **T5** | 信息流无限滚动重检 | 开启专注「看某技术框架发布讨论」→ 打开 `x.com/home` 首屏通过 → 持续向下滚动刷无关八卦满 60 秒 → 触发视口可见文本重检 → 识别 `off_track` 并提醒。 |
| **T6** | 隐私页零触碰 | 专注态打开 `localhost:3000`、Gmail、支付宝或登录页 → 零正文读取、零 AI 请求、零遮罩注入。 |
| **T7** | 断网 / 错 Key 容错 | 故意填错 API Key 或断网后浏览任意网页 → 5 秒内静默降级 `uncertain` 放行，状态条圆点变灰并提示配置异常，绝不卡死或误拦。 |
| **T8** | 收尾沉淀与导出 | 点「完成任务」→ 输入 20 字结论、取消勾选 1 条无关链接 → 点击「一键复制 Markdown」与「下载 `.md`」→ 格式干净可直接贴入 Obsidian。 |
| **T9** | 浏览器开机意图询问 | 分别在设置页切 `first_web_page` 与 `startup_page` 模式重启浏览器：`first_web_page` 进首个普通网页弹毛玻璃询问卡，`startup_page` 启动即弹一次开机询问页且不劫持平时 `Cmd+T`；表态或点跳过后不再重复打扰。 |
| **T10** | 首页分流（可搜索门户 vs 抖音强撤离） | 在 B 站首页瀑布流刷超时触发遮罩 → 点「刷新首页去搜正事」→ 原地刷新滚回顶部并重置宽限（不退出 B 站）；若再次超时被拦 → 取消刷新豁免强制撤离。而在抖音网页版触发遮罩 → 零宽限、零刷新豁免，点「回到正事」直接撤离离开。 |

### 6.3 里程碑质量门禁（QA Gate / 红蓝对抗红线）
每完成一个主要里程碑（如 v1.0 MVP 全功能版、后续 v1.x/v2.0 大版本），必须安排**独立 QA / 红蓝对抗 Agent** 执行冒烟回归与对抗测试，满足以下 4 条底线方可进入正式自用或发布：
1. **P0 零阻断**：主流程冒烟（T1–T10）零崩溃、零白屏、零死锁、零未捕获异常。
2. **隐私零泄露**：Layer 1 隐私直通域零正文读取、零网络上传；API Key 与敏感凭据参数绝不泄漏至控制台日志或非配置端点。
3. **门禁抗绕过**：高危空闲门禁（`high_risk_idle`）与全屏遮罩（`FullscreenShield`）不可通过常规误触、快捷键冲突、URL 大小写/斜杠/追踪参数变形轻易绕过；门户首页刷新豁免不可被无限重复触发。
4. **Fail-Open 零误杀**：网络超时、断网、错 Key、畸形 LLM 响应及 MV3 Service Worker 休眠重启场景下，必须稳定降级放行与恢复状态，绝不锁死正常浏览。
