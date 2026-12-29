# lock-in-pls — 分步开发与实施计划（PLAN）

本文档对应 [PRD.md](./PRD.md)（v1.0 MVP），将整个 Chrome 扩展拆解为 **8 个可独立验证的实施阶段（Phase 0 ~ Phase 7）**。遵循「先打通全部核心功能闭环，再集中做 UI 视觉与易用性精修，再迭代开机引导与首页分流，最后 7 天实景自用」的节奏：完成 **Phase 0–4** 实现核心全功能闭环，**Phase 5** 完成全局 UI 视觉与易用性精修，**Phase 6** 落地开机意图询问与门户/刷屏首页分流策略，**Phase 7** 完成全量实景联调、Prompt 调优与 7 天自用验收。

---

## 1. 推荐项目目录结构（WXT + React + TypeScript + Tailwind CSS）

```text
lock-in-pls/
├── PRD.md
├── PLAN.md
├── package.json
├── wxt.config.ts                     # MV3 manifest 权限、快捷键、Tailwind 插件配置
├── tsconfig.json
├── vitest.config.ts                  # 核心纯逻辑（规则/URL归一化/Prompt解析）单元测试
├── entrypoints/
│   ├── background.ts                 # Service Worker：状态机、事件监听、alarms、LLM 调用
│   ├── content/
│   │   ├── index.tsx                 # Shadow DOM 挂载点、SPA 路由监听、正文与视口提取
│   │   └── style.css                 # 仅注入 Shadow DOM 内部的 Tailwind 样式
│   ├── popup/                        # 工具栏点击面板（开启/管理专注、最近记录）
│   │   ├── index.html
│   │   ├── main.tsx
│   │   └── App.tsx
│   ├── options/                      # 设置页（BYOK 配置测试、高危站、隐私规则、偏好）
│   │   ├── index.html
│   │   ├── main.tsx
│   │   └── App.tsx
│   └── focus-home/                   # 无正事记录时的「专注中转页」（扩展内置页）
│       ├── index.html
│       ├── main.tsx
│       └── App.tsx
├── src/
│   ├── types/
│   │   ├── state.ts                  # UserSettings / RuntimeState / SessionLog 类型
│   │   └── messages.ts               # Background <-> Content <-> Popup 类型化消息协议
│   ├── constants/
│   │   └── defaults.ts               # 默认高危域名、信息流路径、隐私直通规则、默认偏好
│   ├── core/
│   │   ├── storage.ts                # chrome.storage.local 强类型读写封装
│   │   ├── privacy.ts                # Layer 1：隐私直通规则匹配器（纯函数）
│   │   ├── url.ts                    # URL 归一化、高危站/首页/搜索页/信息流识别（纯函数）
│   │   ├── extractor.ts              # DOM 噪声过滤、首屏 300-500 字与视口可见文本提取
│   │   ├── llm.ts                    # OpenAI 兼容 API 客户端、Prompt 构造、JSON 容错与 5s 超时
│   │   ├── markdown.ts               # Obsidian 友好 Markdown 渲染与 .md 文件导出
│   │   └── session-engine.ts         # 会话状态机、缓存判定、连环跑偏计数与智能回退逻辑
│   └── components/
│       ├── IntentCard.tsx            # 意图声明浮卡（含休闲 15/30 分钟出口）
│       ├── StatusPill.tsx            # 页面常驻极简状态条
│       ├── SoftNudgeToast.tsx        # 右上角 30s 倒计时软提醒条
│       ├── FullscreenShield.tsx      # 全屏拦截遮罩（回到正事 / 算正事 / 再看2分钟）
│       └── WrapUpModal.tsx           # 20 字收尾与正事链接勾选导出弹窗
└── tests/
    ├── privacy.test.ts
    ├── url.test.ts
    ├── llm.test.ts
    └── markdown.test.ts
```

---

## 2. 分阶段实施路线（Step-by-Step）

### Phase 0｜工程脚手架与基础底座（预计 0.5 天）

**目标**：搭好可热更新调试的 WXT + React + TypeScript + Tailwind 扩展工程，打通单元测试与类型协议。

- [x] **0.1 初始化 WXT 项目**：初始化 TypeScript + React 模板，接入 Tailwind CSS 与 Vitest。
- [x] **0.2 配置 `wxt.config.ts`**：
  - 声明 MV3 权限：`storage`、`tabs`、`webNavigation`、`alarms` 与 `host_permissions`（`http://*/*`, `https://*/*`）。
  - 注册全局快捷键 `toggle-focus`（默认 `Alt+Shift+L`）。
  - 注册未列在默认菜单中的内置页面 `focus-home`。
- [x] **0.3 建立强类型契约**：
  - 编写 `src/types/state.ts`（`UserSettings`、`RuntimeState`、`SessionLog`）。
  - 编写 `src/types/messages.ts`（统一前后台请求/推送消息枚举与 Payload 类型）。
  - 编写 `src/constants/defaults.ts`（内置高危域名与信息流规则、内置隐私直通域名/路径）。
- [x] **0.4 封装本地存储层**：编写 `src/core/storage.ts`，提供默认值合并、原子更新及 `storage.onChanged` 监听工具。

**Phase 0 验收标准（DoD）**：
- `npm run dev` 启动后，`.output/chrome-mv3` 可成功加载进 Chrome 扩展开发模式，无报错；
- `npm test` 正常跑通示例单测。

---

### Phase 1｜设置页（BYOK）、状态机与基础交互壳子（预计 1 天）

**目标**：让扩展拥有可用的配置入口、稳定的三态切换（`idle` / `focusing` / `leisure`）和页面内 Shadow DOM 基础 UI。

- [x] **1.1 实现 Options 设置页（`entrypoints/options`）**：
  - BYOK 表单：预设服务商下拉（OpenAI / Gemini OpenAI-Compat / DeepSeek / OpenRouter / 自定义）、Base URL、API Key（密码掩码）、Model Name。
  - **「测试连接」按钮**：发最小 JSON 探针到后台测试接口，展示往返耗时或精准报错原因。
  - 高危站点列表、隐私直通规则列表、偏好时长（45s 宽限 / 60s 滚动重检 / 30s 软提醒 / 收尾开关）增删与保存。
- [x] **1.2 实现 Background 会话状态机（`src/core/session-engine.ts` + `entrypoints/background.ts`）**：
  - 实现 `startFocus`、`switchIntent`、`finishFocus`、`cancelFocus`、`startLeisure`、`endLeisure`。
  - 接入 `chrome.alarms` 管理专注倒计时与休闲模式自动过期（绝不使用易失的 `setTimeout`）。
  - 响应全局快捷键打开意图卡片，并更新扩展图标 Badge（如专注中显示绿点/剩余分钟，休闲态显示浅灰标记）。
- [x] **1.3 实现 Popup 面板（`entrypoints/popup`）**：
  - 按 `idle` / `focusing` / `leisure` 三态渲染对应操作界面；支持高频意图快选、实时倒计时与跳转 Options 页。
- [x] **1.4 搭建 Content Script Shadow DOM 容器与基础组件**：
  - 用 WXT `createShadowRootUi`（`cssInjectionMode: 'ui'`）挂载独立 React 根节点，隔离宿主样式。
  - 实现 `StatusPill.tsx`（常驻极简状态条，支持展开快捷菜单与收起）。
  - 实现 `IntentCard.tsx`（`idle` 态访问高危站弹出，包含高频意图、输入框、时长与「纯休闲 15/30 分钟」出口）。

**Phase 1 验收标准（DoD）**：
- 设置页填入真实 API Key 点「测试连接」可返回毫秒级成功提示；
- `idle` 态打开 `bilibili.com` 弹出意图卡片，点「纯休闲 15 分钟」后刷新不再打扰；点开启专注后，普通网页出现极简状态条且重启 Service Worker 后状态不丢失。

---

### Phase 2｜三层检测引擎、SPA 监听与信息流适配（预计 1–1.5 天）

**目标**：跑通核心「页面内容 → 三层漏斗 → 精准 JSON 判定」，重点解决误杀、SPA 切换与无限滚动信息流问题。

- [x] **2.1 Layer 1 隐私直通引擎（`src/core/privacy.ts`）**：
  - 拦截浏览器内部协议、`localhost`/局域网 IP、默认敏感域名（网银/支付/邮箱/登录授权）及用户自定义规则。
  - 补齐 `tests/privacy.test.ts` 覆盖边界 URL。
- [x] **2.2 Layer 2 URL 归一化与站点分类器（`src/core/url.ts`）**：
  - 剥离追踪 query（`utm_*`、`spm_id_from`、`vd_source` 等），保留内容核心参数（`?v=`、`?p=`、`?q=`、`?keyword=`）。
  - 精准识别高危站点的 `homepage`、`search`、`feed`、`content` 四种页面类型。
  - 实现会话级通过缓存（普通内容页缓存命中跳过；信息流页明确**不走永久通过缓存**）。
  - 补齐 `tests/url.test.ts`。
- [x] **2.3 Content Script 正文抽取与 SPA / 宽限 / 滚动调度（`src/core/extractor.ts` + `entrypoints/content`）**：
  - **常规提取**：剥离 `script/style/nav/footer/aside`，优先提取主内容区 300–500 字纯文本 + 标题 + URL。
  - **视口提取**：筛选 `getBoundingClientRect()` 落在当前浏览器视口内的可见文本节点，拼接 300–500 字（用于 X / 小红书 / B 站首页信息流重检）。
  - **SPA 监听与防抖**：结合后台 `webNavigation.onHistoryStateUpdated` 与前台 URL 轮询/History 钩子，加 700ms 防抖等待 `<title>` 与正文稳定。
  - **45 秒首页/搜索宽限期**：进入高危首页或搜索页启动 45s 宽限计时；检测到搜索框 `focus`/`input` 自动顺延；跳转进内容页立即取消宽限并检测。
  - **60 秒信息流周期重检**：停留在信息流页面且标签页可见（`document.visibilityState === 'visible'`）时，累计满 60 秒触发视口文本重新送检。
- [x] **2.4 Layer 3 LLM 语义判定客户端（`src/core/llm.ts`）**：
  - 定义极简 `AiJudgeProvider` 接口（V1 仅实现 `ByokOpenAiProvider`，配合 `api.mode = 'byok'`），零多余代码，为未来扩展托管订阅 Plan 留出干净接入点。
  - 编写结构化 System Prompt（强化「跨站查资料放行、拿不准输出 `uncertain`」原则）。
  - 使用 `AbortController` 实现 **5 秒硬超时**；实现容错 JSON 提取器（兼容模型外包 ```json 代码块的情况）。
  - 任何超时、HTTP 异常或解析失败统一返回 `{ status: 'uncertain', reason: '检测服务暂不可用，已放行', degraded: true }`。
  - 补齐 `tests/llm.test.ts`（Mock 正常、代码块包裹、超时、500 报错）。

**Phase 2 验收标准（DoD）**：
- 在 B 站搜教程 → 点进视频 → 同 Tab 点进娱乐推荐视频，Console / 状态条圆点能在 2 秒内准确区分 `on_track` 与 `off_track`；
- 打开 `localhost`、Gmail、登录页零网络请求；
- 停留在 `x.com/home` 滚动 60 秒后，观察到视口重检请求发出；
- 故意填错 API Key 时，网页浏览完全不受阻断且状态条显示灰点提示。

---

### Phase 3｜渐进式拉回与智能回退闭环（预计 1 天）

**目标**：实现从软提醒到全屏遮罩的完整干预体验，以及丝滑的「回到正事」跳转逻辑。

- [x] **3.1 软提醒条（`src/components/SoftNudgeToast.tsx`）**：
  - 首次 `off_track` 在页面右上角滑出提醒条，展示 AI 一句话理由、30 秒倒计时条与「回到正事」「这页算正事」快捷按钮。
  - 页面切走或跳转回 `on_track` 时自动清理倒计时与提醒条。
- [x] **3.2 全屏拦截遮罩（`src/components/FullscreenShield.tsx`）**：
  - 30 秒倒计时归零、连续打开第 2 个不同 `off_track` 页、或「再看 2 分钟」到期时弹出全屏毛玻璃遮罩。
  - 支持键盘 `Enter` 快速触发「回到正事」。
- [x] **3.3 实现三层「智能回退」逻辑（`src/core/session-engine.ts`）**：
  - 每次判为 `on_track`（非隐私页）时，记录 `tabLastOnTrackUrl[tabId] = url`、`lastOnTrackTabId = tabId`，并将 `{ title, url }` 去重追加至 `onTrackRefs`。
  - 点击「回到正事」按优先级执行：
    1. 同 Tab 有上一个 `on_track` URL 且不等于当前 URL → `chrome.tabs.update(tabId, { url: prevUrl })`（保留 Tab 上下文）；
    2. 跨 Tab 跑偏且 `lastOnTrackTabId` 仍存活 → 激活该 Tab 并关闭当前跑偏 Tab；
    3. 无任何存活正事记录 → 跳转至内置 `entrypoints/focus-home` 页面。
- [x] **3.4 实现「这页算正事」与「再看 2 分钟」**：
  - 「这页算正事」：写入当前会话 `whitelistUrls`、追加到 `onTrackRefs`、清零 `consecutiveOffTrackCount` 并移除遮罩。
  - 「再看 2 分钟」：写入 `snoozedTabs[tabId]` 并创建 `chrome.alarms`（2 分钟后触发）；到期时若该 Tab 仍停留在原跑偏页，重新下发全屏遮罩指令。
- [x] **3.5 构建内置「专注中转页」（`entrypoints/focus-home`）**：
  - 极简干净的静态页面，展示当前专注意图、已专注时长与快速返回工作的提示。

**Phase 3 验收标准（DoD）**：
- 完整跑通 PRD 中的 **T3（同 Tab 跑偏回退）**、**T4（跨 Tab 连环跑偏切回并关页）**；
- 点击「再看 2 分钟」并模拟 Service Worker 休眠后，2 分钟到点依然准确复弹遮罩；
- **此时已达到可装进主力浏览器日用的 Alpha 版本**。

---

### Phase 4｜收尾输出与 Obsidian Markdown 导出（预计 0.5 天）

**目标**：补齐「完成任务 → 一句话沉淀 + 正事链接 → 丢进 Obsidian」的闭环体验。

- [x] **4.1 实现 Markdown 生成与导出模块（`src/core/markdown.ts`）**：
  - 按 PRD 规范生成干净 Markdown（日期时间、意图、时长、一句话结论、勾选项参考链接）。
  - 实现一键复制到剪贴板与 `Blob` 触发 `.md` 文件下载（自动清洗文件名非法字符）。
  - 补齐 `tests/markdown.test.ts`。
- [x] **4.2 实现收尾弹窗（`src/components/WrapUpModal.tsx`）**：
  - 在「完成任务」或专注倒计时归零（且设置开启收尾）时弹出。
  - 输入 20 字结论 + 勾选/取消本次会话记录的 `on_track` 参考链接；提交后写入 `SessionLog`（保留最近 100 条），展示「一键复制 Markdown」「下载 `.md`」「完成关闭」。
- [x] **4.3 Popup 历史记录视图**：
  - 在 Popup 中新增「最近记录」折叠/切换面板，支持快速回看近期专注记录并随时一键复制 Markdown。

**Phase 4 验收标准（DoD）**：
- 跑通 **T8**：完成一次含 3 个正事页面的专注会话，勾选其中 2 个链接并写下结论，复制粘贴进 Obsidian 排版整洁无乱码；下载 `.md` 文件名与内容正确。

---

### Phase 5｜全局 UI 视觉精修与易用性打磨（预计 0.5–1 天）

**目标**：在 Phase 0–4 全部核心功能跑通（Feature Complete）后，从全局视角统一视觉语言、补齐品牌图标、打磨微交互与日常操作手感。

- [x] **5.1 品牌扩展图标与全局视觉统一**：
  - 设计并接入多尺寸扩展图标（`public/icon/16.png`、`32.png`、`48.png`、`128.png` 及 SVG 源文件），告别默认字母图标。
  - 统一全部 7 个界面（`Popup`、`Options`、`IntentCard`、`StatusPill`、`SoftNudgeToast`、`FullscreenShield`、`WrapUpModal`）的色彩层级、字号、圆角、毛玻璃与按钮反馈规范；为 `Popup` 增加深色过渡呼吸边与大圆角内层主容器，柔化浏览器原生直角外壳观感。
- [x] **5.2 克制微交互与动效打磨**：
  - 完善状态条折叠/展开过渡、软提醒滑入与平滑 30s 倒计时进度条、全屏遮罩柔和入场、高危站门禁误点遮罩空白处时的轻抖引导反馈（全部遵循 `prefers-reduced-motion`）。
- [x] **5.3 易用性、回退流重构与键盘流升级**：
  - **移除 `focus-home` 独立中转页，重构「回到正事」情形 C 兜底**：当无已判正事记录时，默认**回退一级（`chrome.tabs.goBack()`）回到跑偏前上一个页面**；若当前 Tab 无后退历史（新开 Tab 直达跑偏页），则关闭跑偏 Tab 或退回原生新标签页；同时增强**全局毛玻璃 + 中间正事弹窗（`FullscreenShield`）** 的自洽性（可直接查看意图、快速切换意图或点击本次已访问正事页），彻底消除跳转中转页的割裂感。
  - 为 `StatusPill` 增加拖拽停靠角落能力并持久化到 `chrome.storage.local`，避免遮挡特定网站的右下角控件。
  - 统一键盘流交互：`Enter` 主操作确认、`Esc` 退出非门禁弹层；修复专注态与输入框焦点下按 `⌥⇧L` 在 macOS 输出字符 `Ò` 吞键的问题（捕获阶段拦截 + 200ms 共享时间戳防抖，实现丝滑呼出与二次按键反切收起）。
  - **自定义专注时长与纯休闲扩展**：`Popup` 与 `IntentCard` 专注时长新增「自定义（`1–480` 分钟）」行内输入；纯休闲模式统一支持 `15 分钟`、`30 分钟`、`今日结束前`（至本地次日 `00:00:00` 自动归位）与 `自定义（1–720 分钟）`。
  - 补充首次未配置 API Key 时的柔和一次性引导横幅；`Options` 整页去重仅保留顶部吸顶栏唯一一个「保存配置」按钮，并在未保存脏状态下展示平台自适应 `按 ⌘S 也可保存` / `按 Ctrl+S 也可保存` 提示。
- [x] **5.4 跨站点深浅主题与 `z-index` 兼容巡检**：
  - 在 B 站、YouTube、X、小红书、GitHub、知乎等深/浅色真实站点逐一检视注入 UI 的对比度、字体清晰度与层级，确保不挡播放器控制条也不被页面顶栏覆盖。
- [x] **5.5 全局微文案（Microcopy）校准**：
  - 统一排查所有按钮、提示与报错文案，确保语气克制、温和、清晰不爹味。

**Phase 5 验收标准（DoD）**：
- Chrome 工具栏与扩展页展示清晰的自定义品牌图标；
- 全部界面视觉风格高度一致，在深色/浅色主流站点上均无错位、遮挡或对比度不足；
- 「回到正事」在无正事记录时自然回退上一页（不再跳转割裂的 `focus-home` 中转页），全局毛玻璃正事弹窗操作顺手；
- `StatusPill` 可自由拖拽换角并跨页/刷新记忆位置，全键盘流与未配 Key 引导体验顺滑。

---

### Phase 6｜开机意图询问与高危首页分流策略（预计 0.5–1 天）

**目标**：落地两项来自真实体验的高价值防遗忘与防误退机制——「浏览器冷启动主动询问意图（三模式可选）」与「可搜索门户首页原地刷新重搜 vs 抖音类纯刷屏强撤离」。

- [x] **6.1 扩展数据模型与设置页配置（`state.ts` / `defaults.ts` / `storage.ts` / `options`）**：
  - `UserPreferences` 新增 `startupPromptMode: 'off' | 'first_web_page' | 'startup_page'`（默认 `'first_web_page'`）；
  - `HighRiskSiteRule` 新增 `homePolicy?: 'searchable_portal' | 'immersive_feed'`（默认 `searchable_portal`，`douyin.com` 默认 `immersive_feed`）；
  - `RuntimeState` 新增 `pendingStartupPrompt?: boolean`，`SessionState` 新增 `portalRefreshCountByUrl?: Record<string, number>`；
  - 在 `Options` 设置页行为偏好中增加「浏览器启动时询问意图」三选一选择器，在高危站点列表中支持逐站切换「可搜索门户」与「纯刷屏强拦截」。
- [x] **6.2 浏览器冷启动主动意图询问（`background.ts` / `content/index.tsx` / `entrypoints/startup-prompt/`）**：
  - 监听 `chrome.runtime.onStartup`：若处于 `idle` 且 `startupPromptMode !== 'off'`，持久化置位 `pendingStartupPrompt = true`；
  - `first_web_page` 模式：冷启动后若当前激活 Tab 已是普通非隐私网页则立刻下发 `UI_OPEN_INTENT_CARD`（`source: 'startup'`），否则在用户打开首个普通非隐私网页时弹出居中毛玻璃意图卡（带「开启专注」「纯休闲」「这次先跳过」三出口）；
  - `startup_page` 模式：冷启动时自动打开一次内置轻量毛玻璃开机询问页（`entrypoints/startup-prompt/`），复用 `IntentCard` 视觉风格，用户表态或跳过后自动关闭/切回新标签页，**绝不劫持平时 `Cmd+T` 的原生新标签页**；
  - 任意入口表态（开启专注 / 开启休闲 / 点击跳过）立即清零 `pendingStartupPrompt`。
- [x] **6.3 高危站首页分流判定与原地刷新重搜（`url.ts` / `session-engine.ts` / `FullscreenShield.tsx` / `content/index.tsx`）**：
  - `classifyPage` 返回 `homePolicy`（除按站点规则外，将 `youtube.com/shorts`、`tiktok.com`、`bilibili.com/v/popular` 等纯刷屏路径显式判为 `immersive_feed`）；
  - `immersive_feed` 页面零搜索宽限期（`isGraceEligible = false`），直接进入快速语义检测，点击「回到正事」严格执行撤离（情形 A → B → C）；
  - `searchable_portal` 门户首页（如 B 站 / YouTube / 小红书 / 知乎首页）首次被拦截时，遮罩主按钮动态文案显示 **「刷新首页去搜正事」**，点击调用 `BACK_TO_WORK` 返回 `strategy: 'reload_portal_home'`：记录该首页已刷新次数（`portalRefreshCountByUrl[normUrl] = 1`），原地重置宽限、滚回顶部并刷新页面（刷新完成后尝试平滑聚焦站内搜索框）；
  - 防无限刷新兜底：同一首页 `portalRefreshCountByUrl[normUrl] >= 1` 时再次被拦截，取消原地刷新豁免，主按钮恢复「回到正事」执行严格撤离。
- [x] **6.4 单元测试与计划同步**：
  - 补充 `url.test.ts`、`session-engine.test.ts`、`intervention.test.ts` 单测，覆盖 `startupPromptMode` 三态流转、`searchable_portal` 首次刷新重搜 vs 第 2 次强制撤离、以及 `douyin.com` / `/shorts` 零豁免撤离；
  - 勾选 `PLAN.md` Phase 6 复选框。

**Phase 6 验收标准（DoD）**：
- 完整跑通 PRD 第 6.2 节 **T9（开机意图询问三模式）** 与 **T10（B 站首页首次刷新重搜 + 二次强撤离 vs 抖音零豁免强撤离）**。

---

### Phase 7｜里程碑红蓝对抗、实景调优与 7 天自用打磨（预计 1 天 + 7 天自用）

**目标**：在正式开启 7 天主力自用前，先由独立 QA / 红蓝对抗 Agent 对 Milestone 1（Phase 0–6 全部代码）做一次冒烟回归与攻防大体检，清零 P0/P1 隐患后再按测试矩阵通关并收集日常打磨点。

- [x] **7.0 Milestone 1 独立 QA 冒烟与边界大体检**：
  - 独立 QA Agent 已完成全量审计并输出《Milestone 1 QA 冒烟与边界排查报告》（发现 1 个 P0、13 个 P1、5 个 P2，均具代码位置与 Chromium 实证复现）。
- [x] **7.0-A Milestone 1 核心缺陷修复（后台数据原子性、状态恢复与 LLM 容错）**：
  - **QA-01 [P0]**：将历史记录按 `session.id` 查重、插入与 100 条裁剪合并至单次 `withKeyLock` 原子写入，并对历史已有重复 ID 保守去重。
  - **QA-02 [P1]**：新增持久化 `RuntimeState.pendingWrapUpSession`，统一所有专注到期入口（含 Worker 初始化/重启），仅在收尾提交或跳过后清除，确保倒计时到期收尾零丢失。
  - **QA-05 [P1]**：`llm.ts` 检测未闭合 `<think>` 思考段与 `finish_reason === 'length'` 截断，禁止将思考草稿中的 JSON 当作正式判定，强制 `uncertain + degraded: true`。
  - **QA-06 [P1]**：新增 `SessionState.tabLastOnTrackAt` 记录各正事 Tab 最近访问时间；`backToWork()` 情形 B 当最近正事 Tab 已关闭时，按最近访问顺序自动切回其他仍存活正事 Tab，全失效才进情形 C。
  - **QA-11 [P1]（存储锁队列部分）**：修复 `storage.ts` 中 `withKeyLock` 异常拒绝传递与引用清理。
  - **QA-12 / QA-13 / QA-15 [P1/P2]**：开机询问页全窗口去重与聚焦、冷启动窗口未就绪时的有界重试恢复，以及切为 `startupPromptMode: 'off'` 时清除旧 `pendingStartupPrompt`。
- [x] **7.0-B Milestone 1 前台交互、生命周期与设置页缺陷修复**：
  - **QA-03 [P1]**：设置页「预览询问页」采用 `?preview=1` 纯沙盒模式，操作仅演示不改动真实专注/休闲状态。
  - **QA-04 [P1]**：修复网页版 `WrapUpModal` 捕获阶段 `stopPropagation` 导致输入框按 `Enter` 无法保存的问题。
  - **QA-07 [P1]**：信息流周期重检（`isFeedRecheck`）视口无文本时禁止回退整页正文抽取，避免误采屏幕外旧文章。
  - **QA-08 [P1]**：SPA 路由切换及进入宽限期统一递增 `checkSequence` 并在消费响应前校验当前归一化 URL，防止旧页迟到响应覆盖新页状态。
  - **QA-09 [P1]**：切走 Tab（页面不可见）时按 PRD §3.3 自动撤回软提醒与倒计时，切回由激活检测重新判定。
  - **QA-10 / QA-11（Options）/ QA-16 [P1/P2]**：设置页按字段维护 dirty 增量保存防双开覆盖、`try/catch/finally` 修复写入失败按钮卡死、统一字段数值范围校验与按钮/`⌘S` 共享。
  - **QA-14 / QA-17 / QA-18 / QA-19 [P1/P2]**：异步挂载 Shadow UI 后二次校验 `ctx.isInvalid` 并复用实例消除监听器累积、`StatusPill` 卸载/失焦时清理拖动监听与定时器、普通内容页首次 `tab_activated` 遵循 700ms 稳定防抖。
- [x] **7.0-C QA Gate 回归复验**：🟢 **Milestone 1 QA Gate 正式通过**（前后三轮独立 QA 累计 26/26 项缺陷 100% 实证关闭，PR #11 补齐 `pendingWrapUpQueue` 队列化彻底根治 N-01 连续到期覆盖，11 个测试文件 / 122 条单测全绿、0 P0/P1，准予进入 7 天主力浏览器自用）。
- [x] **7.0-D Milestone 1 二次 QA 跨场景缺陷收官清零（N-01 ~ N-07）**：
  - **N-01 [P1]**：`pendingWrapUpSession` 跨模式（专注/休闲/空闲及 `enableWrapUp=false` 归位）持久保留，仅在 `completeFocus()` 明确保存或跳过对应 `session.id` 时原子清除；正式 `startup-prompt.html` 存在待收尾快照时优先渲染 `WrapUpModal`，收尾关闭后再平滑展示开机 `IntentCard`。
  - **N-02 [P1]**：新增 `UPDATE_USER_SETTINGS` 消息协议并由 Background 单进程存储锁统一串行写入 Options 全部设置变更（吸顶保存、高危站增删/改策略/恢复默认、隐私规则增删），消除多开设置页跨进程并发覆盖。
  - **N-03 [P1]**：冷启动询问页全窗口查重同时检测 `tab.url` 与导航中的 `tab.pendingUrl`（排除 `preview=1`），且 `tabs.query` 失败时严禁盲目调用 `tabs.create` 误建新页。
  - **N-04 [P1]**：`backToWork()` 在触发 `tabs.update` / `windows.update` / `tabs.remove` 等跨标签页异步调用前先原子完成 `nudgeCount` 拉回计数结算并清空跑偏标记，消除目标正事 Tab 抢先命中缓存导致的漏计竞态（且已由全屏遮罩计数的同一事件不重复累加）。
  - **N-05 [P2]**：导出 `clearDeliveredWrapUpTab()` 并在 Background 监听 `tabs.onUpdated (loading)`、`webNavigation.onCommitted (frameId === 0)` 与 `tabs.onRemoved` 释放投递去重记录，支持同 Tab 刷新或重新导航后恢复未完成收尾卡片。
  - **N-06 [P2]**：Options 为可编辑表单字段维护递增编辑版本号 `fieldEditVersionRef`，保存途中即使将字段改回旧基线值也完整保留最新草稿与待保存脏标记，不被在途保存回填覆盖。
  - **N-07 [P2]**：启动询问页有界重试计数优先持久化至 `chrome.storage.session`（无 `storage.session` 环境优雅回退内存 `WeakMap`），确保同次浏览器启动跨多次 Worker 重建总重试次数严格受限于上限（3 次）并在下次冷启动归零。
- [ ] **7.1 完整执行 PRD 第 6.2 节 T1–T10 端到端测试矩阵**。
- [ ] **7.2 高危站点实测适配微调**：
  - 实测 **B 站、YouTube、X、小红书、淘宝、抖音** 六大站点：确认 SPA 切视频时标题提取不拿到上一页旧标题、侧边推荐栏文字不被误抽进正文。
  - 实测搜索宽限期在各站点搜索框聚焦时的顺延效果，以及首页刷新重搜后的聚焦体验。
- [ ] **7.3 Prompt 误杀/漏拦校准**：
  - 收集 10~15 个容易边界模糊的真实页面（如 B 站硬核科普、知乎技术问答、GitHub Discussions、X 技术大佬 thread），微调 Prompt 与正文抽取权重。
- [ ] **7.4 打包发布本地正式版并开启 7 天 Dogfooding**：
  - 运行 `pnpm build` 生成稳定包，导入主力浏览器连续使用 7 天，记录所有误杀、卡顿或交互摩擦点作为后续小步迭代输入。

---

### Phase 8｜v1.1 Always-on 三态常驻胶囊与 0.5 秒快速锁定（Milestone 2）

**目标**：解决“在 Moodle、GitHub 等非娱乐高危站间发生建设性拖延、因 `idle` 态完全隐身而忘记开启专注”的痛点，将 `StatusPill` 升级为克制优雅的三态常驻环境锚点，并提供当前页标题 0.5 秒一键锁定与全屏自动避让。

- [x] **8.1 数据模型、默认值与存储兼容（`state.ts` / `messages.ts` / `defaults.ts` / `storage.ts`）**：
  - `UserPreferences` 新增 `pillVisibilityMode: 'always_on' | 'focus_only'`（默认 `'always_on'`）与 `pillCollapsed?: boolean`（默认 `false`）；旧版存储数据读取时平滑补齐默认值；
  - `IntentCardSource` 新增 `'pill'`（由点击 `idle`/`leisure` 常驻胶囊唤起，可关闭且展示纯休闲出口）；
  - 统一确保 Content Script 更新 `pillCorner` 与 `pillCollapsed` 均经由 Background `UPDATE_USER_SETTINGS` 串行写入，杜绝跨进程写覆盖。
- [x] **8.2 三态常驻 `StatusPill` 升级（`StatusPill.tsx`）**：
  - 重构 `StatusPill` 接受 `runtimeState: RuntimeState` 与受控 `collapsed` / `onCollapsedChange`；
  - **`idle` 态**：半透明石板暗色胶囊 + 弱琥珀呼吸点，展示 `未锁定意图`（悬停提示 `点击快速锁定当前意图 · ⌥⇧L`），单击直接打开 `IntentCard`（`source: 'pill'`），支持一键折叠为 14px 琥珀圆点及四角拖拽；
  - **`focusing` 态**：保留全部既有交互（状态指示点、意图摘要、实时计时、悬停判定理由、微型操作菜单）；
  - **`leisure` 态**：低饱和石板蓝胶囊展示 `休闲中 · 剩余时间`（或 `休闲 · 今日结束前`），内置实时倒计时归位回调，点击展开微型菜单（**结束休闲并开启专注** / **返回空闲** / **折叠为圆点**）；
  - 折叠圆点形态按三态区分色点（绿/琥珀/蓝灰），悬停提示当前状态，单击展开，拖拽仍可跨角吸附。
- [x] **8.3 当前页标题 0.5 秒快选芯片（`url.ts` 或 `page-title.ts` + `IntentCard.tsx`）**：
  - 实现纯本地标题清洗函数 `extractPageIntentSuggestion(rawTitle: string)`：剔除常见网站后缀（如 ` - YouTube`、`_哔哩哔哩_bilibili`、` | Moodle`、` · GitHub`、` - Google 搜索` 等），合并空白并优雅截断至 28 字符，空标题或纯 URL 返回 `undefined`；
  - `IntentCard` 新增可选 `currentPageSuggestion?: string`，在非独立开机页的 `start` 模式下以柔和翡翠色置顶芯片展示（`当前页：{title}`），点击一键填入意图输入框（同时不消耗任何 AI Token）。
- [x] **8.4 全屏视频/PPT 自动隐藏与挂载调度（`entrypoints/content/index.tsx`）**：
  - 监听 `document` 的 `fullscreenchange` 与 `webkitfullscreenchange`（卸载时清理），全屏状态下自动隐藏 `StatusPill`（当无其他浮层时同步卸载 Shadow DOM），退出全屏立即恢复；
  - 严格守住 **Layer 1 隐私红线**：命中 `isCurrentPagePrivacy === true` 时即便 `pillVisibilityMode === 'always_on'` 也强制零挂载、零正文读取；
  - `IntentCard` / `WrapUpModal` / `FullscreenShield` 打开时隐藏 `StatusPill` 避免视觉叠加；`idle` 态点击胶囊呼出 `IntentCard` 不会干扰或降级已激活的 `high_risk_idle` 强制门禁。
- [x] **8.5 Options 设置页与回归单元测试（`options/App.tsx` + `tests/`）**：
  - Options「行为偏好」区块新增 **「悬浮胶囊显示模式」** 二选一（`始终常驻（推荐）` / `仅专注时显示`），接入字段级 `dirtyPrefFields`、`fieldEditVersionRef` 与 `UPDATE_USER_SETTINGS`；
  - 补齐单测覆盖：`storage.test.ts`（新字段默认值与旧存储兼容）、标题清洗纯函数单测、`ui-interactions.test.tsx`（三态胶囊渲染/点击/折叠/休闲菜单 + 当前页标题芯片）、`content-lifecycle.test.tsx`（`always_on` vs `focus_only`、Layer 1 隐私零挂载、`fullscreenchange` 自动隐藏与恢复）；
  - 勾选 `docs/PLAN.md` Phase 8 复选框。
- [x] **8.6 初始正事锚点与 macOS 零窗口重开首屏询问强化（`messages.ts` / `session-engine.ts` / `background.ts` / `IntentCard.tsx` / `content/index.tsx` / `popup/App.tsx`）**：
  - **发起专注初始正事锚点**：`START_FOCUS` 携带 `originSource`，后台解析源页面 Tab（优先 `sender.tab` 合法 `http(s)`，Popup 查询当前窗口活跃 Tab）传入 `startFocus()`；对满足「非 `high_risk_idle`、合法 `http(s)`、非 Layer 1 隐私页、非门户首页/信息流/沉浸刷屏流」的源页面即刻登记 `lastOnTrackTabId` / `tabLastOnTrackUrl` / `tabLastOnTrackAt`（不预写 `passedUrlCache` 与 `onTrackRefs`），消除源页面首检返回前立刻 `Cmd+T` 跑偏回退至空白新标签页的问题；
  - **macOS 零窗口重开视作新启动**：监听 `windows.onRemoved` 检测普通窗口（`normal`）归零并经 `chrome.storage.session`（含内存回退）持久化 `hadZeroNormalWindows = true`；下次 `windows.onCreated` 新建普通窗口时自动清零并复用 `handleBrowserStartup()` 激活开机意图引导；
  - **开机首次意图卡防误触关闭**：`IntentCard` 在 `source === 'startup'` 下隐藏右上角 `×`、禁用点击遮罩空白/`Esc`/`⌥⇧L` 直接关闭（误触触发轻抖引导并重聚焦输入框），要求用户显式点击「开始专注」「纯休闲」或底部「这次先跳过」表态。

**Phase 8 验收标准（DoD）**：
- `idle` 态打开 Moodle、GitHub、任意普通文档页，角落常驻温和的 `未锁定意图` 胶囊，点一下即可看到当前页标题快选芯片，1 秒锁定「看 Moodle 课件」；随后切到 GitHub 写个人项目，30 秒内正常触发 AI 跑偏提醒并拉回 Moodle；
- 全屏看 YouTube/B 站视频或全屏演示 PPT 时胶囊自动消失，退出全屏立刻回来；
- 折叠成小圆点或拖到任意角落后，切到其他标签页实时同步记住；
- 打开网银/邮箱/登录页/`localhost` 依然 100% 隐身；在设置页切回「仅专注时显示」后，`idle`/`leisure` 态立刻隐藏。

---

## 3. 里程碑红蓝对抗与冒烟测试 SOP（研发常规机制）

为消除「开发者自测盲区」，每完成一个大 Milestone（如 Phase 0–6 v1.0 全功能合入后、以及未来每个大功能版本合并前），统一执行一次独立红蓝对抗闭环：

1. **职责隔离**：由独立于功能开发的 **QA / 红蓝对抗 Agent** 在新开的独立 worktree（基于最新 `main`）上执行审计与对抗测试；**不直接修改生产业务代码**，只提交验证结论、可复现对抗用例（如需）与结构化缺陷报告。
2. **四维攻防范围**：
   - **冒烟回归（Smoke）**：`pnpm typecheck`、`pnpm test`、`pnpm build`、`manifest.json` 最小权限与构建产物核查，以及 T1–T10 核心链路代码走查。
   - **红队攻防（Red Team｜专找绕过与竞态漏洞）**：尝试绕过高危空闲门禁与全屏遮罩（快捷键、焦点劫持、多模态叠加、DOM 隐藏）、通过 URL 变形（大小写、尾部斜杠、追踪参数、hash 路由、子域重定向）穿透缓存或刷穿 `portalRefreshCountByUrl`、多 Tab 并发写 `storage` 竞态、SPA 快速连续切页错乱、模拟 MV3 Service Worker 休眠恢复。
   - **蓝队边界（Blue Team｜专查隐私、容错与内存稳定）**：隐私直通层漏网之鱼（OAuth 回调、内网 IPv4/IPv6、SPA `#/login`）、API Key / URL 凭据是否可能泄漏到日志或非目标端点、断网/超时/5xx/畸形 JSON/超长空 DOM 的 Fail-Open 表现、事件监听器与定时器清理泄漏检查。
   - **分级缺陷报告**：输出按 **`P0（阻断崩溃/隐私泄露/核心绕过）`、`P1（明显体验缺陷/边界 Bug）`、`P2（优化建议）`** 排序的报告，每条必须附精确文件与行号、复现路径、实际 vs 预期及建议修法。
3. **PM 仲裁与修复闭环**：PM 复核每条报告（剔除误报、确认优先级）→ 用户拍板要修清单 → 派发独立 **Bugfix Agent** 在新 worktree 集中修复 + 补回归单测 + 提 PR → Review & 验收 Merge。

---

## 4. 关键工程避坑清单（开发前必读）

1. **MV3 Service Worker 休眠陷阱**：
   - Chrome 会在闲置约 30 秒后杀掉 Background Service Worker。**严禁**用内存变量保存当前专注状态，也**严禁**用 `setTimeout` 管理专注倒计时或「再看 2 分钟」——必须统一读写 `chrome.storage.local` 并使用 `chrome.alarms`。
2. **Shadow DOM 与 Tailwind CSS 隔离陷阱**：
   - 使用 Tailwind 时，宿主页的 `html { font-size: 10px }`（部分网站如 B 站或旧版站会改根字号）会导致 Shadow DOM 内的 `rem` 尺寸缩放异常。建议在 Shadow Root 外层或 Tailwind 配置中将核心尺寸显式使用 `px`（或借助 `postcss-rem-to-pixel` 仅对 content UI 转 `px`），确保在所有网站视觉尺寸完全一致。
3. **BYOK 请求必须走 Background Service Worker**：
   - 不要在 Content Script 里直接 `fetch` 模型 API（会被宿主页 CSP 或 CORS 拦截）；所有 LLM 请求统一经由 `background.ts` 发出。
4. **SPA 标题与正文延迟更新**：
   - B 站与 YouTube 在点击推荐视频时，URL 会先于 `<title>` 和视频标题 DOM 更新 300–600ms。Content Script 检测到 URL 变化后必须防抖等待（并在检测到 `<title>` 仍与上一 URL 相同且未超时时额外等待一次 `MutationObserver`），避免把旧视频的标题配新视频的 URL 发给 AI。
5. **正文提取避开推荐侧边栏**：
   - 在 B 站/YouTube 视频页，右侧推荐列表包含大量娱乐标题；提取器应对 `bilibili.com/video/` 优先抓 `h1.video-title` + `.video-desc-container` + 标签，对 `youtube.com/watch` 优先抓 `h1.ytd-watch-metadata` + `#description-inline-expander`，其它网站回退通用正文清洗逻辑，可极大降低误杀率。
