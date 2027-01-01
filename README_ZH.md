<div align="center">
  <img src="./public/icon/128.png" width="84" height="84" alt="lock-in-pls icon" />
  <h1>lock-in-pls</h1>
  <p><strong>基于意图与页面语义的 AI 专注浏览器扩展 —— 不靠粗暴拉黑，温和防跑偏，顺手沉淀结论。</strong></p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://chromewebstore.google.com/detail/lock-in-pls/oppmkepfbnlklgjgjghkakpjineabhho">
      <img src="https://img.shields.io/badge/Chrome%20Web%20Store-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85-10B981?logo=googlechrome&logoColor=white" alt="Chrome 应用商店一键安装" />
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

## 为什么做 `lock-in-pls`？

传统的网站屏蔽插件只有“全禁”或“全放”：把 B 站、YouTube、X、小红书一刀切封死，你想查个技术教程或行业调研也进不去；一旦放开，侧边栏和首页推荐又很容易把原本 5 分钟的查资料变成 40 分钟的无意识刷屏。

**`lock-in-pls` 不按域名死板封杀，而是根据你当下的「专注意图」理解你正在看的页面。**

告诉它你这会儿准备做什么（例如“查 React 报错”“看 Rust 教程”），它通过你自己的 OpenAI 兼容模型 API（BYOK）判断当前页面是否切题：查资料、看课程丝滑放行，逛偏了才先温和提醒再毛玻璃拉回，任务结束后还能顺手记一句 20 字结论，连同看过的有效链接一键导出到 **Obsidian Markdown**。

---

## 核心特性

- **三态常驻环境胶囊与 0.5 秒快速锁定**
  - 默认在所有非隐私普通网页的 **空闲 / 专注 / 休闲** 三态常驻显示（设置页可随时切回「仅专注时显示」），帮你及时觉察「建设性拖延」（比如本该在 Moodle 看课件却溜去 GitHub 折腾个人项目）。
  - 点击空闲胶囊自带**纯本地当前页标题快选芯片**（零 API 消耗），0.5 秒一键锁定；支持**一键折叠为 14px 极简圆点**与**四角自由拖拽吸附**（跨 Tab 实时记忆），全屏看视频或演示 PPT 时**自动隐藏**。
- **低摩擦意图启动与灵活计时**
  - 支持常驻胶囊、扩展 Popup、全局快捷键 **`Alt+Shift+L`**（macOS 为 `⌥⇧L`）、闲时打开高危站门禁，以及**浏览器冷启动 / macOS 关光窗口重开后的首屏意图询问**（`首次访问网页弹毛玻璃` / `独立开机询问页` / `关闭`，绝不劫持日常 `Cmd+T` 新标签页）。
  - 专注时长支持 **不限时 / 15 / 30 / 60 分钟** 及 **自定义（1–480 分钟）**；纯休闲模式支持 **15 / 30 分钟**、**今日结束前免打扰** 及 **自定义（1–720 分钟）**。
- **三层漏斗语义检测（快、省 Token、故障不误伤）**
  1. **Layer 1 隐私直通**：网银、邮箱、支付、统一登录页、`localhost`、局域网及自定义规则直接跳过，**零正文读取、零上传、零 UI 注入**。
  2. **Layer 2 本地高速放行**：URL 归一化缓存、本会话白名单、**45 秒搜索与门户首页宽限期**（打字自动顺延），以及**信息流 60 秒纯视口周期重检**。
  3. **Layer 3 BYOK 语义判定**：仅将专注意图、页面标题、脱敏 URL 与 ≤480 字可见正文片段发往你自配的模型 API；内置 **5 秒超时 Fail-Open 降级**，网络或接口波动绝不卡死正常浏览。
- **可搜索门户 vs. 纯刷屏流智能分流**
  - B 站、YouTube、X、小红书、知乎等可搜索门户首页，首次超时刷屏允许 **一键刷新首页回到搜索起点**，连续第二次仍停在首页再强制撤离。
  - 抖音、TikTok、YouTube Shorts 等纯沉浸短视频刷屏流，**零宽限直检**，跑偏直接果断拉回。
- **渐进式拉回与智能回退**
  - 首次跑偏先在右上角弹出 **30 秒琥珀色软提醒**（切走标签页自动撤回，不乱升级）。
  - 倒计时归零或连续跑偏升级为**全屏毛玻璃遮罩**，自动暂停页面音视频，提供「回到正事」「这页算正事」「再看 2 分钟」与行内「切换意图」。
  - 点击「回到正事」自动执行三级智能回退：自动将发起专注的源工作页记为初始正事锚点，优先退回同页上一正事页面 → 否则瞬间切回原正事 Tab 并关闭跑偏 Tab → 否则历史回退一级。
- **20 字收尾沉淀与 Obsidian 导出**
  - 专注结束（主动完成或自然到期）弹出轻量化收尾卡片，自动列出本次看过的有效参考链接供勾选。
  - 填一句 20 字结论，支持 **一键复制 Markdown** 或 **下载 `.md` 文件**，Popup 内置最近 100 条历史记录随时回看导出。
- **Shadow DOM 强隔离体验**
  - 统一的深空黑曜石 + 翡翠绿暗色视觉，挂载于 `html` 节点避免 SSR 页面水合冲突；状态胶囊支持四角自由拖拽吸附与跨 Tab 记忆；严格隔离键盘事件冒泡，输入绝不误触 B 站 / YouTube 网页快捷键。

---

## 快速安装

### 方式一：从 Chrome 应用商店一键安装（推荐）

1. 打开 [**Chrome 应用商店 · lock-in-pls**](https://chromewebstore.google.com/detail/lock-in-pls/oppmkepfbnlklgjgjghkakpjineabhho)，点击 **「添加至 Chrome」**（Chrome / Arc / Edge / Brave 通用）；
2. 点击扩展图标进入 **「设置」**，填入你自己的 OpenAI 兼容 API（Base URL、API Key、Model），点 **「测试连接」** 通过后保存即可开始使用！

> **支持的 BYOK 服务商**：内置 **OpenAI**、**Gemini（OpenAI 兼容接口）**、**DeepSeek**、**OpenRouter** 快捷预设，也支持任意自定义 OpenAI 兼容 `/chat/completions` 接口（含本地 Ollama / vLLM 代理）。

### 方式二：从 GitHub Releases 手动导入安装包

1. 前往 [**GitHub Releases**](https://github.com/QiuZekun/lock-in-pls/releases/latest) 下载最新的 **`lock-in-pls-x.y.z-chrome.zip`**；
2. 解压到本地任意固定文件夹；
3. 打开浏览器地址栏输入 `chrome://extensions/` → 打开右上角 **「开发者模式」** → 点击 **「加载已解压的扩展程序」** → 选中解压出来的文件夹。

### 方式三：从源码构建

需要 **Node.js ≥ 20** 和 **pnpm**。

```bash
git clone https://github.com/QiuZekun/lock-in-pls.git
cd lock-in-pls
pnpm install
pnpm build
```

构建完成后，在 `chrome://extensions/` 加载 `.output/chrome-mv3/` 目录即可。

---

## 隐私与安全承诺

- **零后端服务器**：无账号系统、无统计埋点、无任何第三方数据上报。
- **数据完全本地化**：API Key、偏好设置与专注历史仅保存在本地 `chrome.storage.local`。
- **请求严格脱敏**：调用你自配的 LLM 前会自动剔除 URL 中的 `token`、`key`、`secret`、`password` 等敏感参数。
- 完整隐私政策请参阅 [**PRIVACY.md**](./PRIVACY.md)。

---

## 本地开发命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 启动 WXT 开发模式（支持热更新） |
| `pnpm typecheck` | 执行 TypeScript 类型检查（`tsc --noEmit`） |
| `pnpm test` | 运行 Vitest 单元测试与交互回归测试 |
| `pnpm build` | 构建 Chrome MV3 生产包至 `.output/chrome-mv3/` |
| `pnpm zip` | 打包可上传 Chrome 商店 / GitHub Release 的 `.zip` 至 `.output/` |

**技术栈**：[WXT](https://wxt.dev/) · React 19 · TypeScript · Tailwind CSS v4 · Vitest · Chrome Manifest V3

---

## 项目文档与协议

- 产品需求文档：[docs/PRD.md](./docs/PRD.md)
- 分阶段开发计划：[docs/PLAN.md](./docs/PLAN.md)
- 隐私政策：[PRIVACY.md](./PRIVACY.md)
- 开源协议：[MIT](./LICENSE)
