import type {
  ApiConfig,
  HighRiskSiteRule,
  RuntimeState,
  UserPreferences,
  UserSettings,
} from '../types/state';

/** chrome.storage.local 顶层存储键名 */
export const STORAGE_KEYS = {
  USER_SETTINGS: 'userSettings',
  RUNTIME_STATE: 'runtimeState',
  SESSION_LOGS: 'sessionLogs',
} as const;

/** 最近历史意图最大保留数（PRD 3.1） */
export const MAX_RECENT_INTENTS = 5;

/** 本地收尾记录最大保留条数（PRD 3.4） */
export const MAX_SESSION_LOGS = 100;

/** 待收尾会话持久化队列最大保留条数（按 session.id 去重，防极端无限堆积） */
export const MAX_PENDING_WRAP_UP_QUEUE = 20;

/**
 * 内置默认高危站点及信息流路径规则（PRD 3.1 & 3.2）
 * 覆盖：B 站 / YouTube / X / Twitter / 小红书 / 淘宝 / 京东 / 知乎 / 微博 / 抖音
 */
export const DEFAULT_HIGH_RISK_DOMAINS: HighRiskSiteRule[] = [
  {
    domain: 'bilibili.com',
    feedPaths: ['/', '/v/popular'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'youtube.com',
    feedPaths: ['/', '/feed/trending', '/feed/subscriptions', '/shorts'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'x.com',
    feedPaths: ['/', '/home', '/explore'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'twitter.com',
    feedPaths: ['/', '/home', '/explore'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'xiaohongshu.com',
    feedPaths: ['/', '/explore'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'taobao.com',
    feedPaths: ['/'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'jd.com',
    feedPaths: ['/'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'zhihu.com',
    feedPaths: ['/', '/hot', '/follow'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'weibo.com',
    feedPaths: ['/', '/hot'],
    homePolicy: 'searchable_portal',
  },
  {
    domain: 'douyin.com',
    feedPaths: ['/', '/discover', '/hot'],
    homePolicy: 'immersive_feed',
  },
];

/**
 * 内置 Layer 1 隐私直通保护规则（零读取、零上传，PRD 3.2 Layer 1）
 */
export interface BuiltinPrivacyRules {
  /** 浏览器内置与本地文件协议 */
  protocols: readonly string[];
  /** 本地开发主机名与回环地址 */
  localHosts: readonly string[];
  /** 局域网本地域名后缀 */
  localHostSuffixes: readonly string[];
  /** 私有局域网 IPv4 前缀（另含 172.16.0.0/12 段） */
  privateIpv4Prefixes: readonly string[];
  /** 敏感服务域名（邮箱、网银、支付、统一登录） */
  sensitiveDomains: readonly string[];
  /** 登录与鉴权子域名前缀（如 login.* / auth.* / sso.* / oauth*） */
  authHostPrefixes: readonly string[];
  /** 登录、授权与支付结算路径关键词 */
  sensitivePathKeywords: readonly string[];
}

export const DEFAULT_PRIVACY_RULES: BuiltinPrivacyRules = {
  protocols: [
    'chrome:',
    'edge:',
    'about:',
    'chrome-extension:',
    'file:',
    'devtools:',
    'brave:',
    'arc:',
    'vivaldi:',
  ],
  localHosts: ['localhost', '127.0.0.1', '0.0.0.0', '[::1]', '::1'],
  localHostSuffixes: ['.local', '.lan', '.localhost', '.internal'],
  privateIpv4Prefixes: ['192.168.', '10.'],
  sensitiveDomains: [
    // 邮箱与私密办公
    'mail.google.com',
    'outlook.live.com',
    'outlook.office.com',
    'outlook.office365.com',
    'mail.qq.com',
    'wx.mail.qq.com',
    'mail.163.com',
    'mail.126.com',
    'mail.proton.me',
    'protonmail.com',
    // 网银与支付
    'alipay.com',
    'pay.weixin.qq.com',
    'wx.tenpay.com',
    'stripe.com',
    'paypal.com',
    'unionpay.com',
    '95516.com',
    'icbc.com.cn',
    'ccb.com',
    'cmbchina.com',
    'abchina.com',
    'boc.cn',
    'bankcomm.com',
    'psbc.com',
    'chase.com',
    'bankofamerica.com',
    'wellsfargo.com',
    'citibank.com',
    // 核心统一身份认证
    'accounts.google.com',
    'login.microsoftonline.com',
    'appleid.apple.com',
  ],
  authHostPrefixes: ['login.', 'auth.', 'sso.', 'oauth'],
  sensitivePathKeywords: [
    '/login',
    '/signin',
    '/sign-in',
    '/oauth',
    '/authorize',
    '/checkout',
    '/payment',
  ],
};

/** 默认行为偏好（45s 宽限 / 60s 信息流重检 / 30s 软提醒 / 120s 再看2分钟 / 开启收尾 / 右下角三态常驻状态胶囊 / 首次访问网页询问开机意图） */
export const DEFAULT_PREFERENCES: UserPreferences = {
  gracePeriodSec: 45,
  feedRecheckSec: 60,
  softNudgeSec: 30,
  snoozeSec: 120,
  enableWrapUp: true,
  pillCorner: 'bottom-right',
  pillVisibilityMode: 'always_on',
  pillCollapsed: false,
  startupPromptMode: 'first_web_page',
};

/** 默认预设高频意图（PRD 3.1） */
export const DEFAULT_PRESET_INTENTS: string[] = [
  '查技术报错',
  '写代码查文档',
  '看课程视频',
  '调研工具与方案',
  '阅读技术文章',
];

/** 默认 BYOK API 配置 */
export const DEFAULT_API_CONFIG: ApiConfig = {
  mode: 'byok',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
};

/** 默认完整用户配置 */
export const DEFAULT_USER_SETTINGS: UserSettings = {
  api: DEFAULT_API_CONFIG,
  highRiskDomains: DEFAULT_HIGH_RISK_DOMAINS,
  customPrivacyRules: [],
  presetIntents: DEFAULT_PRESET_INTENTS,
  recentIntents: [],
  preferences: DEFAULT_PREFERENCES,
};

/** 默认全局运行态 */
export const DEFAULT_RUNTIME_STATE: RuntimeState = {
  mode: 'idle',
};
