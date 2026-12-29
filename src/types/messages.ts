import type {
  ApiConfig,
  RuntimeState,
  SessionLog,
  SessionLogRef,
  SessionState,
  UserSettings,
  UserSettingsPatch,
  VerdictRecord,
} from './state';

/**
 * Background <-> Content <-> Popup / Options 强类型消息协议
 */

/** 页面分类（用于三层检测漏斗与宽限/重检策略） */
export type DetectedPageType = 'content' | 'feed' | 'search' | 'homepage';

/** 常驻极简状态条圆点状态 */
export type StatusPillIndicator =
  | 'on_track'
  | 'grace'
  | 'checking'
  | 'off_track'
  | 'degraded';

/** 检测漏斗命中层级 */
export type DetectionLayerHit =
  | 'privacy'
  | 'whitelist'
  | 'snooze'
  | 'cache'
  | 'grace'
  | 'llm';

/** 页面干预等级指令 */
export type InterventionAction = 'none' | 'soft_nudge' | 'fullscreen_shield';

/** 全屏拦截遮罩触发原因 */
export type ShieldTriggerReason =
  | 'soft_nudge_timeout'
  | 'consecutive_off_track'
  | 'snooze_expired';

/** 意图声明卡片唤起入口来源 */
export type IntentCardSource =
  | 'shortcut'
  | 'high_risk_idle'
  | 'startup'
  | 'pill';

/** 开启专注动作的发起入口来源 */
export type FocusOriginSource = IntentCardSource | 'popup';

/** 智能回退命中策略（对应 PRD 3.3 门户原地刷新重搜 + 情形 A / B / C） */
export type SmartFallbackStrategy =
  | 'reload_portal_home'
  | 'same_tab_previous_url'
  | 'switch_to_on_track_tab'
  | 'history_go_back'
  | 'close_or_newtab';

export interface StateSnapshot {
  runtimeState: RuntimeState;
  settings: UserSettings;
}

export interface StatusPillPayload {
  indicator: StatusPillIndicator;
  intent: string;
  startedAt: number;
  endAt?: number;
  reason?: string;
}

export interface CheckPageRequestPayload {
  url: string;
  title: string;
  pageType: DetectedPageType;
  /** 抽取的 300-500 字最小必要文本片段 */
  snippet: string;
  /** 是否为信息流 60 秒周期视口重检 */
  isFeedRecheck?: boolean;
}

export interface CheckPageResponsePayload {
  layer: DetectionLayerHit;
  verdict?: VerdictRecord;
  pill?: StatusPillPayload;
  intervention: InterventionAction;
  softNudgeSec?: number;
  shieldTrigger?: ShieldTriggerReason;
  /** 当前页面是否支持门户首页首次「刷新首页去搜正事」豁免 */
  canReloadPortal?: boolean;
}

export type TestConnectionResult =
  | {
      connected: true;
      latencyMs: number;
      model: string;
    }
  | {
      connected: false;
      error: string;
      statusCode?: number;
      latencyMs?: number;
    };

/**
 * 前台（Popup / Options / Content） -> Background 请求协议映射表
 */
export interface BackgroundRequestMap {
  /** 1. 获取状态与历史记录 */
  GET_STATE: {
    request: undefined;
    response: StateSnapshot;
  };
  GET_SESSION_LOGS: {
    request: undefined;
    response: { logs: SessionLog[] };
  };

  /** 2. 会话控制（专注 / 切换意图 / 收尾完成 / 放弃结束 / 休闲模式） */
  START_FOCUS: {
    request: {
      intent: string;
      durationMin?: number;
      originSource?: FocusOriginSource;
    };
    response: { runtimeState: RuntimeState };
  };
  SWITCH_INTENT: {
    request: { intent: string };
    response: { runtimeState: RuntimeState };
  };
  COMPLETE_FOCUS: {
    request: {
      takeaway?: string;
      refs?: SessionLogRef[];
      skipWrapUp?: boolean;
      sessionSnapshot?: SessionState;
    };
    response: { runtimeState: RuntimeState; log?: SessionLog };
  };
  CANCEL_FOCUS: {
    request: undefined;
    response: { runtimeState: RuntimeState };
  };
  START_LEISURE: {
    request: { durationMin?: number; untilEndOfDay?: boolean };
    response: { runtimeState: RuntimeState };
  };
  END_LEISURE: {
    request: undefined;
    response: { runtimeState: RuntimeState };
  };
  DISMISS_STARTUP_PROMPT: {
    request: undefined;
    response: { runtimeState: RuntimeState };
  };

  /** 3. 页面检测请求与软提醒超时上报 */
  CHECK_IDLE_HIGH_RISK: {
    request: { url: string };
    response: {
      shouldPromptIntent: boolean;
      matchedDomain?: string;
      shouldPromptStartup?: boolean;
    };
  };
  CHECK_PAGE: {
    request: CheckPageRequestPayload;
    response: CheckPageResponsePayload;
  };
  SOFT_NUDGE_EXPIRED: {
    request: { url: string };
    response: { shouldShowShield: boolean; canReloadPortal?: boolean };
  };

  /** 4. 智能回退（「回到正事」） */
  BACK_TO_WORK: {
    request: { currentUrl?: string };
    response: {
      strategy: SmartFallbackStrategy;
      targetUrl?: string;
      targetTabId?: number;
    };
  };

  /** 5. 会话临时白名单（「这页算正事」） */
  WHITELIST_CURRENT_PAGE: {
    request: { url: string; title: string };
    response: { runtimeState: RuntimeState; normalizedUrl: string };
  };

  /** 6. 再看 2 分钟（Snooze） */
  SNOOZE_CURRENT_PAGE: {
    request: { url: string; durationSec?: number; reason?: string };
    response: { runtimeState: RuntimeState; snoozeUntil: number };
  };

  /** 7. BYOK 模型连通性测试 */
  TEST_API_CONNECTION: {
    request: { api: ApiConfig };
    response: TestConnectionResult;
  };

  /** 8. 用户配置局部更新（统一由 Background 单进程存储锁串行写入，防止双开设置页并发覆盖） */
  UPDATE_USER_SETTINGS: {
    request: { patch: UserSettingsPatch };
    response: { settings: UserSettings };
  };
}

export type BackgroundMessageType = keyof BackgroundRequestMap;

export type BackgroundRequestMessage<
  K extends BackgroundMessageType = BackgroundMessageType,
> = {
  [T in K]: BackgroundRequestMap[T]['request'] extends undefined
    ? { type: T; payload?: undefined }
    : { type: T; payload: BackgroundRequestMap[T]['request'] };
}[K];

export type BackgroundResponsePayload<K extends BackgroundMessageType> =
  BackgroundRequestMap[K]['response'];

/** 统一消息响应信封 */
export type MessageEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export type BackgroundMessageResponse<K extends BackgroundMessageType> =
  MessageEnvelope<BackgroundResponsePayload<K>>;

/**
 * Background -> Content Script UI 指令协议（通过 chrome.tabs.sendMessage 下发）
 */
export type ContentUiCommandMessage =
  | {
      type: 'UI_SYNC_STATE';
      payload: { runtimeState: RuntimeState };
    }
  | {
      type: 'UI_OPEN_INTENT_CARD';
      payload: { source: IntentCardSource; matchedDomain?: string };
    }
  | {
      type: 'UI_UPDATE_STATUS_PILL';
      payload: StatusPillPayload;
    }
  | {
      type: 'UI_TRIGGER_PAGE_CHECK';
      payload: {
        reason: 'tab_activated' | 'history_state_updated';
        url?: string;
      };
    }
  | {
      type: 'UI_SHOW_SOFT_NUDGE';
      payload: { url: string; reason: string; countdownSec: number };
    }
  | {
      type: 'UI_SHOW_FULLSCREEN_SHIELD';
      payload: {
        url: string;
        intent: string;
        reason: string;
        startedAt: number;
        trigger: ShieldTriggerReason;
        canReloadPortal?: boolean;
      };
    }
  | {
      type: 'UI_DISMISS_INTERVENTION';
      payload?: undefined;
    }
  | {
      type: 'UI_OPEN_WRAP_UP';
      payload: { session: SessionState };
    };

export type ContentUiCommandType = ContentUiCommandMessage['type'];
