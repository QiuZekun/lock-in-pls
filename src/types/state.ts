/**
 * 核心数据存储结构与运行态类型定义
 * 严格对齐 PRD.md 第 4.2 节
 */

/** V1 仅实现自填 API ('byok')；预留未来托管订阅 ('managed_plan') 扩展位 */
export type ApiMode = 'byok';

/** 浏览器冷启动主动意图询问模式 */
export type StartupPromptMode = 'off' | 'first_web_page' | 'startup_page';

/** 高危站点首页分流策略（可搜索门户 vs 纯沉浸刷屏流） */
export type HighRiskSitePolicy = 'searchable_portal' | 'immersive_feed';

export interface ApiConfig {
  mode: ApiMode;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface HighRiskSiteRule {
  /** 高危站点主域名（如 'bilibili.com'、'x.com'） */
  domain: string;
  /** 被视为无限滚动信息流的路径列表（如 ['/', '/home', '/explore']） */
  feedPaths: string[];
  /** 首页分流策略（默认 'searchable_portal'；douyin.com 默认 'immersive_feed'） */
  homePolicy?: HighRiskSitePolicy;
}

/** 页面常驻极简状态条停靠角落 */
export type PillCorner =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

/** 页面悬浮状态胶囊显示策略（始终三态常驻 vs 仅专注时显示） */
export type PillVisibilityMode = 'always_on' | 'focus_only';

export interface UserPreferences {
  /** 首页/搜索过渡宽限期时长（秒），默认 45 */
  gracePeriodSec: number;
  /** 信息流视口周期重检间隔（秒），默认 60 */
  feedRecheckSec: number;
  /** 软提醒倒计时时长（秒），默认 30 */
  softNudgeSec: number;
  /** 「再看 2 分钟」Snooze 时长（秒），默认 120 */
  snoozeSec: number;
  /** 完成任务时是否弹出收尾输出卡片，默认 true */
  enableWrapUp: boolean;
  /** 常驻状态条停靠角落，默认 'bottom-right' */
  pillCorner?: PillCorner;
  /** 常驻状态胶囊显示模式，默认 'always_on' */
  pillVisibilityMode: PillVisibilityMode;
  /** 常驻状态胶囊是否收起为 14px 极简圆点，默认 false */
  pillCollapsed?: boolean;
  /** 浏览器启动时主动询问意图模式，默认 'first_web_page' */
  startupPromptMode: StartupPromptMode;
}

/** 1. 用户配置 */
export interface UserSettings {
  api: ApiConfig;
  /** 高危域名及信息流路径规则 */
  highRiskDomains: HighRiskSiteRule[];
  /** 用户追加的隐私跳过域名/关键词 */
  customPrivacyRules: string[];
  /** 自定义高频意图 */
  presetIntents: string[];
  /** 最近 5 条使用过的意图 */
  recentIntents: string[];
  preferences: UserPreferences;
}

/** 支持嵌套字段局部更新的 UserSettings 补丁类型 */
export interface UserSettingsPatch {
  api?: Partial<ApiConfig>;
  highRiskDomains?: HighRiskSiteRule[];
  customPrivacyRules?: string[];
  presetIntents?: string[];
  recentIntents?: string[];
  preferences?: Partial<UserPreferences>;
}

/** AI 语义判定三态结果 */
export type VerdictStatus = 'on_track' | 'off_track' | 'uncertain';

/** URL 会话缓存判定记录 */
export interface VerdictRecord {
  status: VerdictStatus;
  /** 不超过 25 字的一句话中文理由 */
  reason: string;
  /** 判定完成时间戳（ms） */
  judgedAt: number;
  /** 是否因超时/网络异常/配置错误触发 Fail-Open 降级放行 */
  degraded?: boolean;
}

/** 收尾附带的正事参考链接记录 */
export interface OnTrackRef {
  title: string;
  url: string;
  visitedAt: number;
}

/** Tab 级 Snooze 持久化元数据（兼容 MV3 Service Worker 休眠唤醒后校验原跑偏页与理由） */
export interface SnoozedTabMeta {
  normalizedUrl: string;
  reason: string;
  snoozeUntil: number;
}

/** 专注会话运行态 */
export interface SessionState {
  id: string;
  intent: string;
  startedAt: number;
  /** 可选倒计时截止时间戳（ms） */
  endAt?: number;
  /** 连续跑偏计数（>= 2 直接触发全屏遮罩） */
  consecutiveOffTrackCount: number;
  /** 最近一次判为 off_track 的归一化 URL（避免同一跑偏页重检重复累加连续计数） */
  lastOffTrackNormalizedUrl?: string;
  /** 最近一次已计入 nudgeCount 的拦截页面归一化 URL（避免同一跑偏拦截事件重复累加） */
  lastShieldCountedUrl?: string;
  /** 当前会话判为 off_track 的归一化 URL -> 理由映射 */
  offTrackReasons?: Record<string, string>;
  /** 本次拉回次数 */
  nudgeCount: number;
  /** 最近一次正事 Tab ID */
  lastOnTrackTabId?: number;
  /** 各 Tab 内最近一个正事 URL（支持同 Tab 回退） */
  tabLastOnTrackUrl: Record<number, string>;
  /** 各正事 Tab 最近访问时间戳（ms，原正事 Tab 被关时按最近存活顺序回退） */
  tabLastOnTrackAt?: Record<number, number>;
  /** 非信息流 URL 缓存 */
  passedUrlCache: Record<string, VerdictRecord>;
  /** 用户点击「这页算正事」加入的白名单 */
  whitelistUrls: string[];
  /** tabId -> snooze 到期时间戳（ms） */
  snoozedTabs: Record<number, number>;
  /** tabId -> snooze 时的原归一化 URL 与理由元数据 */
  snoozedTabMeta?: Record<number, SnoozedTabMeta>;
  /** 各门户首页原地刷新重搜已用次数（normalizedUrl -> count，防无限刷新） */
  portalRefreshCountByUrl?: Record<string, number>;
  /** 收尾附带正事链接 */
  onTrackRefs: OnTrackRef[];
}

/** 扩展全局三种运行模式 */
export type RuntimeMode = 'idle' | 'focusing' | 'leisure';

/** 2. 当前运行态 */
export interface RuntimeState {
  mode: RuntimeMode;
  /** 休闲模式到期时间戳（ms） */
  leisureEndAt?: number;
  /** 休闲模式展示语义标签（如「今日结束前」免打扰） */
  leisureLabel?: 'until_end_of_day';
  /** 冷启动待弹出意图询问标记 */
  pendingStartupPrompt?: boolean;
  /** 自然到期尚未完成收尾的队首会话快照（与 pendingWrapUpQueue[0] 同步，100% 向后兼容） */
  pendingWrapUpSession?: SessionState;
  /** 自然到期尚未完成收尾的会话持久化队列（按 session.id 去重，最新到期在队首，上限 20 条） */
  pendingWrapUpQueue?: SessionState[];
  /** 专注中会话详情（仅在 focusing 态有效） */
  session?: SessionState;
}

export interface SessionLogRef {
  title: string;
  url: string;
}

/** 3. 历史收尾记录 */
export interface SessionLog {
  id: string;
  intent: string;
  startedAt: number;
  endedAt: number;
  durationMin: number;
  /** 20 字一句话结论 */
  takeaway: string;
  refs: SessionLogRef[];
  nudgeCount: number;
}
