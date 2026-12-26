import { DEFAULT_PREFERENCES, MAX_RECENT_INTENTS } from '../constants/defaults';
import type {
  CheckPageRequestPayload,
  CheckPageResponsePayload,
  ContentUiCommandMessage,
  DetectedPageType,
  InterventionAction,
  SmartFallbackStrategy,
  StateSnapshot,
  StatusPillIndicator,
  StatusPillPayload,
  TestConnectionResult,
} from '../types/messages';
import type {
  ApiConfig,
  HighRiskSiteRule,
  OnTrackRef,
  RuntimeState,
  SessionLog,
  SessionLogRef,
  SessionState,
  SnoozedTabMeta,
  StartupPromptMode,
  VerdictRecord,
} from '../types/state';
import { createAiJudgeProvider } from './llm';
import { isPrivacyUrl } from './privacy';
import {
  appendSessionLog,
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  setRuntimeState,
  updateRuntimeState,
  updateUserSettings,
} from './storage';
import { computeSessionDurationMin } from '../utils/time';
import {
  classifyPage,
  normalizeDomainRule,
  normalizeUrlForCache,
  sanitizeUrlForLlm,
} from './url';

export { normalizeDomainRule };

/** chrome.alarms 定时任务名称常量 */
export const ALARM_NAMES = {
  FOCUS_END: 'lock-in-pls:focus-end',
  LEISURE_END: 'lock-in-pls:leisure-end',
  BADGE_TICK: 'lock-in-pls:badge-tick',
} as const;

export const SNOOZE_ALARM_PREFIX = 'lock-in-pls:snooze:';

export function buildSnoozeAlarmName(tabId: number): string {
  return `${SNOOZE_ALARM_PREFIX}${tabId}`;
}

export function parseSnoozeAlarmTabId(alarmName: string): number | undefined {
  if (!alarmName.startsWith(SNOOZE_ALARM_PREFIX)) {
    return undefined;
  }
  const raw = alarmName.slice(SNOOZE_ALARM_PREFIX.length);
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const tabId = Number(raw);
  return Number.isSafeInteger(tabId) ? tabId : undefined;
}

export const API_TEST_TIMEOUT_MS = 5_000;

function createSessionId(now: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess-${now}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 更新最近意图列表：去重并将最新意图置顶，最多保留 MAX_RECENT_INTENTS（5）条
 */
export function prependRecentIntent(
  recentIntents: readonly string[],
  intent: string,
): string[] {
  const trimmed = intent.trim();
  if (!trimmed) {
    return [...recentIntents].slice(0, MAX_RECENT_INTENTS);
  }
  return [
    trimmed,
    ...recentIntents
      .map((item) => item.trim())
      .filter((item) => item.length > 0 && item !== trimmed),
  ].slice(0, MAX_RECENT_INTENTS);
}

/**
 * 判断 URL 主机名是否命中高危域名列表（支持子域名如 www.bilibili.com 命中 bilibili.com，
 * 同时严格按点号边界匹配，避免 netflix.com 误命中 x.com）
 */
export function matchHighRiskDomain(
  url: string,
  rules: readonly HighRiskSiteRule[],
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
  if (!hostname) {
    return undefined;
  }

  for (const rule of rules) {
    const cleanDomain = normalizeDomainRule(rule.domain);
    if (!cleanDomain) continue;
    if (hostname === cleanDomain || hostname.endsWith(`.${cleanDomain}`)) {
      return cleanDomain;
    }
  }

  return undefined;
}

async function clearAllSnoozeAlarms(
  sessionHint?: Pick<SessionState, 'snoozedTabs'>,
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms?.clear) {
    return;
  }

  const alarmNamesToClear = new Set<string>();

  if (typeof chrome.alarms.getAll === 'function') {
    try {
      const allAlarms = await chrome.alarms.getAll();
      for (const alarm of allAlarms) {
        if (alarm.name.startsWith(SNOOZE_ALARM_PREFIX)) {
          alarmNamesToClear.add(alarm.name);
        }
      }
    } catch {
      // Fall back to persisted snoozedTabs keys below
    }
  }

  if (sessionHint) {
    for (const key of Object.keys(sessionHint.snoozedTabs)) {
      const tabId = Number(key);
      if (Number.isInteger(tabId)) {
        alarmNamesToClear.add(buildSnoozeAlarmName(tabId));
      }
    }
  }

  try {
    const current = await getRuntimeState();
    if (current.session) {
      for (const key of Object.keys(current.session.snoozedTabs)) {
        const tabId = Number(key);
        if (Number.isInteger(tabId)) {
          alarmNamesToClear.add(buildSnoozeAlarmName(tabId));
        }
      }
    }
  } catch {
    // Ignore storage read failure during teardown
  }

  if (alarmNamesToClear.size > 0) {
    await Promise.all(
      Array.from(alarmNamesToClear).map((name) => chrome.alarms.clear(name)),
    );
  }
}

async function clearSessionAlarms(
  sessionHint?: Pick<SessionState, 'snoozedTabs'>,
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms?.clear) {
    return;
  }
  await Promise.all([
    chrome.alarms.clear(ALARM_NAMES.FOCUS_END),
    chrome.alarms.clear(ALARM_NAMES.LEISURE_END),
    chrome.alarms.clear(ALARM_NAMES.BADGE_TICK),
    clearAllSnoozeAlarms(sessionHint),
  ]);
}

/**
 * 根据当前运行态同步扩展工具栏图标 Badge
 * - focusing：绿色徽标（有倒计时显示剩余分钟，否则显示 ON）
 * - leisure：灰色徽标（显示 休）
 * - idle：清空徽标
 */
export async function syncExtensionBadge(
  state: RuntimeState,
  now: number = Date.now(),
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.action) {
    return;
  }

  try {
    if (state.mode === 'focusing' && state.session) {
      let text = 'ON';
      if (state.session.endAt !== undefined) {
        const remainingMin = Math.max(
          1,
          Math.ceil((state.session.endAt - now) / 60_000),
        );
        text = remainingMin > 99 ? '99+' : `${remainingMin}m`;
      }
      await chrome.action.setBadgeBackgroundColor({ color: '#059669' });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
      await chrome.action.setBadgeText({ text });
      return;
    }

    if (state.mode === 'leisure') {
      await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
      if (typeof chrome.action.setBadgeTextColor === 'function') {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
      await chrome.action.setBadgeText({ text: '休' });
      return;
    }

    await chrome.action.setBadgeText({ text: '' });
  } catch {
    // Ignore badge errors in restricted/non-UI test contexts
  }
}

export interface ReconcileExpiredResult {
  runtimeState: RuntimeState;
  expired: boolean;
  /** 若因专注倒计时自然归零而归位 idle，保留归位前的完整会话快照用于收尾弹窗 */
  expiredFocusSession?: SessionState;
}

/**
 * MV3 Service Worker 休眠恢复与倒计时归零归位：
 * 原子检查专注倒计时 endAt 或休闲倒计时 leisureEndAt 是否已到期；
 * 到期则保留刚结束的 SessionState 快照并归位 idle
 */
export async function reconcileExpiredState(
  now: number = Date.now(),
): Promise<ReconcileExpiredResult> {
  let expiredFocusSession: SessionState | undefined;
  let didExpire = false;

  const runtimeState = await updateRuntimeState((prev) => {
    const focusExpired =
      prev.mode === 'focusing' &&
      prev.session?.endAt !== undefined &&
      prev.session.endAt <= now;

    const leisureExpired =
      prev.mode === 'leisure' &&
      prev.leisureEndAt !== undefined &&
      prev.leisureEndAt <= now;

    if (focusExpired || leisureExpired) {
      didExpire = true;
      if (focusExpired && prev.session) {
        expiredFocusSession = prev.session;
      }
      return { mode: 'idle' };
    }

    return prev;
  });

  if (didExpire) {
    await clearSessionAlarms(expiredFocusSession);
    await syncExtensionBadge(runtimeState, now);
    return {
      runtimeState,
      expired: true,
      ...(expiredFocusSession ? { expiredFocusSession } : {}),
    };
  }

  return { runtimeState, expired: false };
}

/**
 * 获取当前完整状态快照（自动执行过期归位与 Badge 同步）
 */
export async function getStateSnapshot(
  now: number = Date.now(),
): Promise<{
  snapshot: StateSnapshot;
  expired: boolean;
  expiredFocusSession?: SessionState;
}> {
  const [{ runtimeState, expired, expiredFocusSession }, settings] =
    await Promise.all([reconcileExpiredState(now), getUserSettings()]);
  await syncExtensionBadge(runtimeState, now);
  return {
    snapshot: { runtimeState, settings },
    expired,
    ...(expiredFocusSession ? { expiredFocusSession } : {}),
  };
}

/**
 * 开启专注模式
 */
export async function startFocus(
  intent: string,
  durationMin?: number,
  now: number = Date.now(),
): Promise<RuntimeState> {
  const trimmedIntent = intent.trim();
  if (!trimmedIntent) {
    throw new Error('请输入本次专注意图');
  }

  if (
    durationMin !== undefined &&
    (!Number.isFinite(durationMin) || durationMin <= 0)
  ) {
    throw new Error('专注时长必须为大于 0 的分钟数');
  }

  const endAt =
    durationMin !== undefined
      ? now + Math.round(durationMin * 60_000)
      : undefined;

  const session: SessionState = {
    id: createSessionId(now),
    intent: trimmedIntent,
    startedAt: now,
    ...(endAt !== undefined ? { endAt } : {}),
    consecutiveOffTrackCount: 0,
    nudgeCount: 0,
    tabLastOnTrackUrl: {},
    passedUrlCache: {},
    whitelistUrls: [],
    snoozedTabs: {},
    onTrackRefs: [],
  };

  await clearSessionAlarms();

  if (endAt !== undefined && typeof chrome !== 'undefined' && chrome.alarms?.create) {
    await Promise.all([
      chrome.alarms.create(ALARM_NAMES.FOCUS_END, { when: endAt }),
      chrome.alarms.create(ALARM_NAMES.BADGE_TICK, { periodInMinutes: 1 }),
    ]);
  }

  const [runtimeState] = await Promise.all([
    setRuntimeState({ mode: 'focusing', session }),
    updateUserSettings((prev) => ({
      recentIntents: prependRecentIntent(prev.recentIntents, trimmedIntent),
    })),
  ]);

  await syncExtensionBadge(runtimeState, now);
  return runtimeState;
}

/**
 * 切换当前专注会话意图（不结束当前会话，同步更新 recentIntents 并清空 passedUrlCache）
 */
export async function switchIntent(
  intent: string,
  now: number = Date.now(),
): Promise<RuntimeState> {
  const trimmedIntent = intent.trim();
  if (!trimmedIntent) {
    throw new Error('请输入新的专注意图');
  }

  const { runtimeState: current } = await reconcileExpiredState(now);
  if (current.mode !== 'focusing' || !current.session) {
    throw new Error('当前未处于专注状态，无法切换意图');
  }

  await clearAllSnoozeAlarms();

  const runtimeState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }
    const {
      lastOffTrackNormalizedUrl: _dropOffTrack,
      lastShieldCountedUrl: _dropCounted,
      offTrackReasons: _dropReasons,
      snoozedTabMeta: _dropSnoozeMeta,
      portalRefreshCountByUrl: _dropPortalRefresh,
      ...restSession
    } = prev.session;
    return {
      mode: 'focusing',
      session: {
        ...restSession,
        intent: trimmedIntent,
        consecutiveOffTrackCount: 0,
        passedUrlCache: {},
        snoozedTabs: {},
      },
    };
  });

  if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
    throw new Error('当前未处于专注状态，无法切换意图');
  }

  await updateUserSettings((prev) => ({
    recentIntents: prependRecentIntent(prev.recentIntents, trimmedIntent),
  }));

  await syncExtensionBadge(runtimeState, now);
  return runtimeState;
}

export interface CompleteFocusPayload {
  takeaway?: string;
  refs?: SessionLogRef[];
  skipWrapUp?: boolean;
  /** 可选会话快照：支持专注倒计时已自动归位 idle 后在收尾弹窗中补写 SessionLog */
  sessionSnapshot?: SessionState;
}

/**
 * 完成专注任务并回到 idle；只要 !payload?.skipWrapUp 且存在活跃会话或 sessionSnapshot，
 * 即写入 SessionLog（允许 takeaway 留空或仅保存 refs，自动维持最近 100 条上限）
 */
export async function completeFocus(
  payload?: CompleteFocusPayload,
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; log?: SessionLog }> {
  const current = await getRuntimeState();
  const activeMatchesSnapshot =
    current.mode === 'focusing' &&
    current.session !== undefined &&
    (!payload?.sessionSnapshot ||
      current.session.id === payload.sessionSnapshot.id);

  const targetSession: SessionState | undefined = activeMatchesSnapshot
    ? current.session
    : payload?.sessionSnapshot;

  let log: SessionLog | undefined;

  if (targetSession && !payload?.skipWrapUp) {
    const existingLogs = await getSessionLogs();
    const alreadyLogged = existingLogs.find(
      (item) => item.id === targetSession.id,
    );

    if (alreadyLogged) {
      log = alreadyLogged;
    } else {
      const endedAt = Math.max(now, targetSession.startedAt);
      const durationMin = computeSessionDurationMin(targetSession, endedAt);
      const defaultRefs: SessionLogRef[] = targetSession.onTrackRefs.map(
        ({ title, url }) => ({ title, url }),
      );

      log = {
        id: targetSession.id,
        intent: targetSession.intent,
        startedAt: targetSession.startedAt,
        endedAt,
        durationMin,
        takeaway: (payload?.takeaway ?? '').trim(),
        refs: payload?.refs
          ? payload.refs.map(({ title, url }) => ({ title, url }))
          : defaultRefs,
        nudgeCount: targetSession.nudgeCount,
      };

      await appendSessionLog(log);
    }
  }

  // 若用户在旧会话倒计时结束后已重新开启新会话，补交旧收尾弹窗时不中断当前新会话
  const shouldPreserveNewMode =
    payload?.sessionSnapshot !== undefined &&
    !activeMatchesSnapshot &&
    current.mode !== 'idle';

  if (shouldPreserveNewMode) {
    return {
      runtimeState: current,
      ...(log ? { log } : {}),
    };
  }

  await clearSessionAlarms(current.session);
  const runtimeState = await setRuntimeState({ mode: 'idle' });
  await syncExtensionBadge(runtimeState, now);

  return {
    runtimeState,
    ...(log ? { log } : {}),
  };
}

/**
 * 主动放弃/结束专注，清理定时器并直接回到 idle
 */
export async function cancelFocus(
  now: number = Date.now(),
): Promise<RuntimeState> {
  await clearSessionAlarms();
  const runtimeState = await setRuntimeState({ mode: 'idle' });
  await syncExtensionBadge(runtimeState, now);
  return runtimeState;
}

/**
 * 计算本地时区当天结束（即次日 00:00:00.000）的毫秒时间戳
 */
export function computeEndOfLocalDayMs(now: number = Date.now()): number {
  const current = new Date(now);
  const nextMidnight = new Date(
    current.getFullYear(),
    current.getMonth(),
    current.getDate() + 1,
    0,
    0,
    0,
    0,
  ).getTime();
  return nextMidnight > now ? nextMidnight : nextMidnight + 86_400_000;
}

export type StartLeisureInput =
  | number
  | {
      durationMin?: number;
      untilEndOfDay?: boolean;
    };

/**
 * 开启纯休闲放行模式（支持固定/自定义分钟数或「今日结束前」，到期通过 chrome.alarms 自动回到 idle）
 */
export async function startLeisure(
  input: StartLeisureInput,
  now: number = Date.now(),
): Promise<RuntimeState> {
  let leisureEndAt: number;
  let isUntilEndOfDay = false;

  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) {
      throw new Error('休闲时长必须为大于 0 的分钟数');
    }
    leisureEndAt = now + Math.round(input * 60_000);
  } else if (input && typeof input === 'object') {
    if (input.untilEndOfDay) {
      isUntilEndOfDay = true;
      leisureEndAt = computeEndOfLocalDayMs(now);
    } else {
      const durationMin = input.durationMin;
      if (
        durationMin === undefined ||
        !Number.isFinite(durationMin) ||
        durationMin <= 0
      ) {
        throw new Error('休闲时长必须为大于 0 的分钟数');
      }
      leisureEndAt = now + Math.round(durationMin * 60_000);
    }
  } else {
    throw new Error('无效的休闲时长参数');
  }

  await clearSessionAlarms();

  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    await chrome.alarms.create(ALARM_NAMES.LEISURE_END, { when: leisureEndAt });
  }

  const runtimeState = await setRuntimeState({
    mode: 'leisure',
    leisureEndAt,
    ...(isUntilEndOfDay ? { leisureLabel: 'until_end_of_day' } : {}),
  });

  await syncExtensionBadge(runtimeState, now);
  return runtimeState;
}

/**
 * 提前结束纯休闲放行模式，回到 idle
 */
export async function endLeisure(
  now: number = Date.now(),
): Promise<RuntimeState> {
  await clearSessionAlarms();
  const runtimeState = await setRuntimeState({ mode: 'idle' });
  await syncExtensionBadge(runtimeState, now);
  return runtimeState;
}

/**
 * 判断当前页面在本次专注会话中是否支持「刷新首页去搜正事」豁免：
 * 仅当命中 searchable_portal 可搜索门户首页（isPortalHome === true）且已刷新次数 < 1 时为 true
 */
export function canReloadPortalPage(
  url: string,
  session: Pick<SessionState, 'portalRefreshCountByUrl'>,
  highRiskDomains: readonly HighRiskSiteRule[],
): boolean {
  const normalizedUrl = normalizeUrlForCache(url);
  if (!normalizedUrl) {
    return false;
  }
  const classification = classifyPage(url, highRiskDomains);
  if (
    !classification.isPortalHome ||
    classification.homePolicy !== 'searchable_portal'
  ) {
    return false;
  }
  const usedCount = session.portalRefreshCountByUrl?.[normalizedUrl] ?? 0;
  return usedCount < 1;
}

/**
 * 清零浏览器冷启动待询问意图标记（用户点击「这次先跳过」或按 Esc 时调用）
 */
export async function dismissStartupPrompt(
  now: number = Date.now(),
): Promise<RuntimeState> {
  await reconcileExpiredState(now);
  return updateRuntimeState((prev) => {
    if (!prev.pendingStartupPrompt) {
      return prev;
    }
    const { pendingStartupPrompt: _drop, ...rest } = prev;
    return rest;
  });
}

export interface HandleBrowserStartupResult {
  runtimeState: RuntimeState;
  expired: boolean;
  expiredFocusSession?: SessionState;
  startupMode: StartupPromptMode;
  openedStartupPage?: boolean;
  promptedTabId?: number;
}

/**
 * 浏览器冷启动主动询问调度（chrome.runtime.onStartup）：
 * 1. 先执行 reconcileExpiredState() 归位已过期的专注/休闲态；
 * 2. 若仍处于 idle 且 startupPromptMode !== 'off'，持久化标记 pendingStartupPrompt: true；
 * 3. startup_page 模式：去重检查并打开一次内置 startup-prompt.html（不劫持 Cmd+T 新标签页）；
 * 4. first_web_page 模式：若当前活跃 Tab 已是普通非隐私 http/https 网页则立刻下发 UI_OPEN_INTENT_CARD({ source: 'startup' })，
 *    否则保留 pendingStartupPrompt: true 等待首个普通非隐私网页加载时弹出。
 */
export async function handleBrowserStartup(
  now: number = Date.now(),
): Promise<HandleBrowserStartupResult> {
  const [{ runtimeState: reconciledState, expired, expiredFocusSession }, settings] =
    await Promise.all([reconcileExpiredState(now), getUserSettings()]);

  await syncExtensionBadge(reconciledState, now);

  const startupMode: StartupPromptMode =
    settings.preferences.startupPromptMode ?? 'first_web_page';

  if (reconciledState.mode !== 'idle' || startupMode === 'off') {
    return {
      runtimeState: reconciledState,
      expired,
      ...(expiredFocusSession ? { expiredFocusSession } : {}),
      startupMode,
    };
  }

  const runtimeState = await updateRuntimeState((prev) =>
    prev.mode === 'idle' ? { ...prev, pendingStartupPrompt: true } : prev,
  );

  if (runtimeState.mode !== 'idle' || !runtimeState.pendingStartupPrompt) {
    return {
      runtimeState,
      expired,
      ...(expiredFocusSession ? { expiredFocusSession } : {}),
      startupMode,
    };
  }

  if (startupMode === 'startup_page') {
    const startupPageUrl =
      typeof chrome !== 'undefined' &&
      typeof chrome.runtime?.getURL === 'function'
        ? chrome.runtime.getURL('startup-prompt.html')
        : 'chrome-extension://local/startup-prompt.html';

    let openedStartupPage = false;

    if (typeof chrome !== 'undefined' && chrome.tabs) {
      let existingTab: chrome.tabs.Tab | undefined;
      if (typeof chrome.tabs.query === 'function') {
        try {
          let tabsInWin = await chrome.tabs.query({ currentWindow: true });
          if (tabsInWin.length === 0) {
            tabsInWin = await chrome.tabs.query({});
          }
          existingTab = tabsInWin.find((tab) => {
            const candidate =
              tab.url ||
              (tab as chrome.tabs.Tab & { pendingUrl?: string }).pendingUrl ||
              '';
            return candidate.startsWith(startupPageUrl);
          });
        } catch {
          // Ignore early startup tab query errors
        }
      }

      if (!existingTab && typeof chrome.tabs.create === 'function') {
        try {
          await chrome.tabs.create({ url: startupPageUrl, active: true });
          openedStartupPage = true;
        } catch {
          // Window may not be ready yet; pendingStartupPrompt remains persisted
        }
      } else if (
        existingTab &&
        typeof existingTab.id === 'number' &&
        !existingTab.active &&
        typeof chrome.tabs.update === 'function'
      ) {
        try {
          await chrome.tabs.update(existingTab.id, { active: true });
        } catch {
          // Ignore activation error
        }
      }
    }

    return {
      runtimeState,
      expired,
      ...(expiredFocusSession ? { expiredFocusSession } : {}),
      startupMode,
      openedStartupPage,
    };
  }

  // startupMode === 'first_web_page'
  let promptedTabId: number | undefined;
  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.tabs?.query === 'function' &&
    typeof chrome.tabs?.sendMessage === 'function'
  ) {
    try {
      let activeTabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (activeTabs.length === 0) {
        activeTabs = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
      }

      const targetTab = activeTabs.find(
        (tab): tab is chrome.tabs.Tab & { id: number; url: string } =>
          typeof tab.id === 'number' &&
          isHttpUrl(tab.url) &&
          !isPrivacyUrl(tab.url, settings.customPrivacyRules),
      );

      if (targetTab) {
        const matchedDomain = matchHighRiskDomain(
          targetTab.url,
          settings.highRiskDomains,
        );
        const command: Extract<
          ContentUiCommandMessage,
          { type: 'UI_OPEN_INTENT_CARD' }
        > = {
          type: 'UI_OPEN_INTENT_CARD',
          payload: {
            source: 'startup',
            ...(matchedDomain ? { matchedDomain } : {}),
          },
        };
        promptedTabId = targetTab.id;
        await chrome.tabs.sendMessage(targetTab.id, command);
      }
    } catch {
      // Restored tab content script may not be mounted yet; CHECK_IDLE_HIGH_RISK will catch pendingStartupPrompt
    }
  }

  return {
    runtimeState,
    expired,
    ...(expiredFocusSession ? { expiredFocusSession } : {}),
    startupMode,
    ...(promptedTabId !== undefined ? { promptedTabId } : {}),
  };
}

export interface HandleSessionAlarmResult {
  runtimeState: RuntimeState;
  expired: boolean;
  expiredFocusSession?: SessionState;
  wrapUpCommand?: {
    tabId: number;
    command: Extract<ContentUiCommandMessage, { type: 'UI_OPEN_WRAP_UP' }>;
  };
  snoozeShieldCommand?: {
    tabId: number;
    command: Extract<
      ContentUiCommandMessage,
      { type: 'UI_SHOW_FULLSCREEN_SHIELD' }
    >;
  };
}

/** 按 storage 实例隔离记录已下发过到期收尾弹窗的会话 ID，防止闹钟与前台轮询并发重复下发 */
const dispatchedWrapUpByStorage = new WeakMap<object, Set<string>>();
const fallbackDispatchedWrapUpIds = new Set<string>();

function getDispatchedWrapUpSet(): Set<string> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    let scoped = dispatchedWrapUpByStorage.get(chrome.storage.local);
    if (!scoped) {
      scoped = new Set<string>();
      dispatchedWrapUpByStorage.set(chrome.storage.local, scoped);
    }
    return scoped;
  }
  return fallbackDispatchedWrapUpIds;
}

/**
 * 专注倒计时自然归零后：若 enableWrapUp 开启，向当前窗口活跃的普通非隐私网页 Tab 下发 UI_OPEN_WRAP_UP
 */
export async function dispatchExpiredFocusWrapUp(
  expiredSession: SessionState,
): Promise<HandleSessionAlarmResult['wrapUpCommand']> {
  const dispatchedSet = getDispatchedWrapUpSet();
  if (dispatchedSet.has(expiredSession.id)) {
    return undefined;
  }

  const settings = await getUserSettings();
  if (!settings.preferences.enableWrapUp) {
    dispatchedSet.add(expiredSession.id);
    return undefined;
  }

  if (
    typeof chrome === 'undefined' ||
    !chrome.tabs?.query ||
    !chrome.tabs?.sendMessage
  ) {
    return undefined;
  }

  const isEligibleWebTab = (
    tab: chrome.tabs.Tab | undefined,
  ): tab is chrome.tabs.Tab & { id: number; url: string } =>
    Boolean(
      tab &&
        typeof tab.id === 'number' &&
        isHttpUrl(tab.url) &&
        !isPrivacyUrl(tab.url, settings.customPrivacyRules),
    );

  let targetTab: (chrome.tabs.Tab & { id: number; url: string }) | undefined;

  try {
    const currentWinTabs = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    targetTab = currentWinTabs.find(isEligibleWebTab);

    if (!targetTab) {
      const lastFocusedTabs = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      targetTab = lastFocusedTabs.find(isEligibleWebTab);
    }
  } catch {
    return undefined;
  }

  if (!targetTab) {
    return undefined;
  }

  dispatchedSet.add(expiredSession.id);
  if (dispatchedSet.size > 50) {
    const oldest = dispatchedSet.values().next().value;
    if (oldest !== undefined) {
      dispatchedSet.delete(oldest);
    }
  }

  const command: Extract<
    ContentUiCommandMessage,
    { type: 'UI_OPEN_WRAP_UP' }
  > = {
    type: 'UI_OPEN_WRAP_UP',
    payload: { session: expiredSession },
  };

  try {
    await chrome.tabs.sendMessage(targetTab.id, command);
  } catch {
    // Ignore when target tab content script is unavailable
  }

  return {
    tabId: targetTab.id,
    command,
  };
}

function isHttpUrl(url: string | undefined): url is string {
  return Boolean(
    url && (url.startsWith('http://') || url.startsWith('https://')),
  );
}

function isUrlWhitelisted(
  whitelistUrls: readonly string[],
  normalizedUrl: string,
): boolean {
  return whitelistUrls.some(
    (entry) =>
      entry === normalizedUrl || normalizeUrlForCache(entry) === normalizedUrl,
  );
}

function omitNumericRecordKey<T>(
  record: Record<number, T> | undefined,
  keyToOmit: number,
): Record<number, T> {
  if (!record) return {};
  const next: Record<number, T> = {};
  for (const [k, v] of Object.entries(record)) {
    const numKey = Number(k);
    if (numKey !== keyToOmit) {
      next[numKey] = v;
    }
  }
  return next;
}

async function handleSnoozeExpiredAlarm(
  tabId: number,
  now: number,
): Promise<HandleSessionAlarmResult> {
  const reconciled = await reconcileExpiredState(now);
  if (reconciled.expired) {
    return reconciled;
  }

  const [current, settings] = await Promise.all([
    getRuntimeState(),
    getUserSettings(),
  ]);

  if (current.mode !== 'focusing' || !current.session) {
    return { runtimeState: current, expired: false };
  }

  const existingSnoozeUntil = current.session.snoozedTabs[tabId];
  // 若该 Tab 在旧 alarm 触发前已重新设置了更晚的 snooze，忽略本次旧 alarm
  if (
    typeof existingSnoozeUntil === 'number' &&
    existingSnoozeUntil > now
  ) {
    return { runtimeState: current, expired: false };
  }

  const savedMeta: SnoozedTabMeta | undefined =
    current.session.snoozedTabMeta?.[tabId];

  // 先清理该 Tab 已到期的 snoozedTabs 与 snoozedTabMeta 记录
  let nextState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }
    const currentUntil = prev.session.snoozedTabs[tabId];
    if (typeof currentUntil === 'number' && currentUntil > now) {
      return prev;
    }
    const nextSnoozedTabs = omitNumericRecordKey(
      prev.session.snoozedTabs,
      tabId,
    );
    const nextSnoozedMeta = omitNumericRecordKey(
      prev.session.snoozedTabMeta,
      tabId,
    );
    const { snoozedTabMeta: _dropMeta, ...restSession } = prev.session;
    return {
      mode: 'focusing',
      session: {
        ...restSession,
        snoozedTabs: nextSnoozedTabs,
        ...(Object.keys(nextSnoozedMeta).length > 0
          ? { snoozedTabMeta: nextSnoozedMeta }
          : {}),
      },
    };
  });

  if (
    nextState.mode !== 'focusing' ||
    !nextState.session ||
    typeof chrome === 'undefined' ||
    !chrome.tabs?.get
  ) {
    return { runtimeState: nextState, expired: false };
  }

  let tab: chrome.tabs.Tab | undefined;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    // Tab 已被关闭，直接结束
    return { runtimeState: nextState, expired: false };
  }

  if (!tab || !isHttpUrl(tab.url)) {
    return { runtimeState: nextState, expired: false };
  }

  if (isPrivacyUrl(tab.url, settings.customPrivacyRules)) {
    return { runtimeState: nextState, expired: false };
  }

  const currentNormalizedUrl = normalizeUrlForCache(tab.url);
  const expectedNormalizedUrl =
    savedMeta?.normalizedUrl ?? nextState.session.lastOffTrackNormalizedUrl;

  if (!expectedNormalizedUrl || currentNormalizedUrl !== expectedNormalizedUrl) {
    return { runtimeState: nextState, expired: false };
  }

  if (isUrlWhitelisted(nextState.session.whitelistUrls, currentNormalizedUrl)) {
    return { runtimeState: nextState, expired: false };
  }

  let shieldPayload:
    | Extract<
        ContentUiCommandMessage,
        { type: 'UI_SHOW_FULLSCREEN_SHIELD' }
      >['payload']
    | undefined;

  nextState = await updateRuntimeState((prev) => {
    if (
      prev.mode !== 'focusing' ||
      !prev.session ||
      isUrlWhitelisted(prev.session.whitelistUrls, currentNormalizedUrl)
    ) {
      return prev;
    }

    const reason =
      savedMeta?.reason ||
      prev.session.offTrackReasons?.[currentNormalizedUrl] ||
      '暂时放行时间已到，请回到当前专注意图';

    const canReloadPortal = canReloadPortalPage(
      tab.url!,
      prev.session,
      settings.highRiskDomains,
    );

    shieldPayload = {
      url: tab.url!,
      intent: prev.session.intent,
      reason,
      startedAt: prev.session.startedAt,
      trigger: 'snooze_expired',
      canReloadPortal,
    };

    return {
      mode: 'focusing',
      session: {
        ...prev.session,
        nudgeCount: prev.session.nudgeCount + 1,
        lastShieldCountedUrl: currentNormalizedUrl,
      },
    };
  });

  if (!shieldPayload) {
    return { runtimeState: nextState, expired: false };
  }

  const command: Extract<
    ContentUiCommandMessage,
    { type: 'UI_SHOW_FULLSCREEN_SHIELD' }
  > = {
    type: 'UI_SHOW_FULLSCREEN_SHIELD',
    payload: shieldPayload,
  };

  if (typeof chrome !== 'undefined' && chrome.tabs?.sendMessage) {
    try {
      await chrome.tabs.sendMessage(tabId, command);
    } catch {
      // Ignore when target tab content script is unavailable
    }
  }

  return {
    runtimeState: nextState,
    expired: false,
    snoozeShieldCommand: {
      tabId,
      command,
    },
  };
}

/**
 * 处理 chrome.alarms 到期回调（含专注/休闲到期、Badge 分钟刷新及 per-tab Snooze 到期复弹）
 */
export async function handleSessionAlarm(
  alarmName: string,
  now: number = Date.now(),
): Promise<HandleSessionAlarmResult> {
  const snoozeTabId = parseSnoozeAlarmTabId(alarmName);
  if (snoozeTabId !== undefined) {
    return handleSnoozeExpiredAlarm(snoozeTabId, now);
  }

  if (
    alarmName !== ALARM_NAMES.FOCUS_END &&
    alarmName !== ALARM_NAMES.LEISURE_END &&
    alarmName !== ALARM_NAMES.BADGE_TICK
  ) {
    return {
      runtimeState: await getRuntimeState(),
      expired: false,
    };
  }

  const result = await reconcileExpiredState(now);
  let wrapUpCommand: HandleSessionAlarmResult['wrapUpCommand'];

  if (result.expired && result.expiredFocusSession) {
    wrapUpCommand = await dispatchExpiredFocusWrapUp(
      result.expiredFocusSession,
    );
  } else if (!result.expired) {
    if (
      result.runtimeState.mode === 'focusing' &&
      result.runtimeState.session?.endAt !== undefined
    ) {
      await syncExtensionBadge(result.runtimeState, now);
    } else if (
      alarmName === ALARM_NAMES.BADGE_TICK &&
      typeof chrome !== 'undefined' &&
      chrome.alarms?.clear
    ) {
      await chrome.alarms.clear(ALARM_NAMES.BADGE_TICK);
      await syncExtensionBadge(result.runtimeState, now);
    }
  }

  return {
    ...result,
    ...(wrapUpCommand ? { wrapUpCommand } : {}),
  };
}

/**
 * 标签页关闭清理：移除对应 Tab 的 snooze alarm 及会话内的 Tab 状态映射
 */
export async function handleTabRemoved(tabId: number): Promise<void> {
  if (typeof chrome !== 'undefined' && chrome.alarms?.clear) {
    try {
      await chrome.alarms.clear(buildSnoozeAlarmName(tabId));
    } catch {
      // Ignore alarm clear error
    }
  }

  const current = await getRuntimeState();
  if (current.mode !== 'focusing' || !current.session) {
    return;
  }

  const hasReference =
    tabId in current.session.snoozedTabs ||
    Boolean(
      current.session.snoozedTabMeta && tabId in current.session.snoozedTabMeta,
    ) ||
    tabId in current.session.tabLastOnTrackUrl ||
    current.session.lastOnTrackTabId === tabId;

  if (!hasReference) {
    return;
  }

  await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }

    const nextSnoozedTabs = omitNumericRecordKey(
      prev.session.snoozedTabs,
      tabId,
    );
    const nextSnoozedMeta = omitNumericRecordKey(
      prev.session.snoozedTabMeta,
      tabId,
    );
    const nextTabLastUrl = omitNumericRecordKey(
      prev.session.tabLastOnTrackUrl,
      tabId,
    );

    const {
      lastOnTrackTabId: prevLastTabId,
      snoozedTabMeta: _dropMeta,
      ...restSession
    } = prev.session;

    return {
      mode: 'focusing',
      session: {
        ...restSession,
        ...(prevLastTabId !== undefined && prevLastTabId !== tabId
          ? { lastOnTrackTabId: prevLastTabId }
          : {}),
        tabLastOnTrackUrl: nextTabLastUrl,
        snoozedTabs: nextSnoozedTabs,
        ...(Object.keys(nextSnoozedMeta).length > 0
          ? { snoozedTabMeta: nextSnoozedMeta }
          : {}),
      },
    };
  });
}

/**
 * 软提醒 30s 倒计时归零上报：
 * 校验仍处于 focusing 态且当前归一化 URL 未在白名单、未处于有效 Snooze，
 * 累加 nudgeCount（对同一跑偏拦截事件去重）并允许升级为全屏遮罩
 */
export async function handleSoftNudgeExpired(
  tabId: number | undefined,
  payload: { url: string },
  now: number = Date.now(),
): Promise<{
  shouldShowShield: boolean;
  canReloadPortal?: boolean;
  runtimeState: RuntimeState;
}> {
  const [{ runtimeState: current }, settings] = await Promise.all([
    reconcileExpiredState(now),
    getUserSettings(),
  ]);

  if (current.mode !== 'focusing' || !current.session) {
    return { shouldShowShield: false, runtimeState: current };
  }

  if (isPrivacyUrl(payload.url, settings.customPrivacyRules)) {
    return { shouldShowShield: false, runtimeState: current };
  }

  const normalizedUrl = normalizeUrlForCache(payload.url);
  if (!normalizedUrl) {
    return { shouldShowShield: false, runtimeState: current };
  }

  if (isUrlWhitelisted(current.session.whitelistUrls, normalizedUrl)) {
    return { shouldShowShield: false, runtimeState: current };
  }

  if (tabId !== undefined) {
    const snoozeUntil = current.session.snoozedTabs[tabId];
    if (typeof snoozeUntil === 'number' && snoozeUntil > now) {
      return { shouldShowShield: false, runtimeState: current };
    }
  }

  let shouldShowShield = false;

  const runtimeState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }

    if (isUrlWhitelisted(prev.session.whitelistUrls, normalizedUrl)) {
      return prev;
    }

    if (tabId !== undefined) {
      const snoozeUntil = prev.session.snoozedTabs[tabId];
      if (typeof snoozeUntil === 'number' && snoozeUntil > now) {
        return prev;
      }
    }

    shouldShowShield = true;

    // 同一跑偏拦截事件不重复叠加 nudgeCount
    if (prev.session.lastShieldCountedUrl === normalizedUrl) {
      return prev;
    }

    return {
      mode: 'focusing',
      session: {
        ...prev.session,
        nudgeCount: prev.session.nudgeCount + 1,
        lastShieldCountedUrl: normalizedUrl,
      },
    };
  });

  const canReloadPortal =
    shouldShowShield && runtimeState.session
      ? canReloadPortalPage(
          payload.url,
          runtimeState.session,
          settings.highRiskDomains,
        )
      : undefined;

  return {
    shouldShowShield,
    ...(canReloadPortal !== undefined ? { canReloadPortal } : {}),
    runtimeState,
  };
}

export interface BackToWorkResult {
  strategy: SmartFallbackStrategy;
  targetUrl?: string;
  targetTabId?: number;
  runtimeState: RuntimeState;
}

/**
 * 三级「智能回退」（严格遵循 PRD 3.3 情形 A / B / C 优先级）：
 * - 情形 A（同 Tab 跑偏）：当前 Tab 存在上一正事 URL 且归一化后不等于当前跑偏页 -> 同 Tab 退回上一正事 URL；
 * - 情形 B（跨 Tab 跑偏）：存在其他存活的最近正事 Tab -> 激活该正事 Tab 并聚焦窗口，同时关闭当前跑偏 Tab；若原正事 Tab 已关则自动降级进入情形 C；
 * - 情形 C（尚无存活正事记录）：
 *   1. 优先执行 chrome.tabs.goBack(currentTabId) 回退一级（history_go_back）；
 *   2. 若当前 Tab 退无可退（无后退历史），检查当前窗口标签页数：多于 1 个则关闭当前跑偏 Tab，仅剩最后 1 个则导航至 chrome://newtab（close_or_newtab）。
 */
export async function backToWork(
  currentTabId: number | undefined,
  payload?: { currentUrl?: string },
  now: number = Date.now(),
): Promise<BackToWorkResult> {
  const [{ runtimeState: current }, settings] = await Promise.all([
    reconcileExpiredState(now),
    getUserSettings(),
  ]);

  let currentTabSnapshot: chrome.tabs.Tab | undefined;
  let effectiveCurrentUrl = payload?.currentUrl?.trim() ?? '';
  if (
    !effectiveCurrentUrl &&
    currentTabId !== undefined &&
    typeof chrome !== 'undefined' &&
    chrome.tabs?.get
  ) {
    try {
      currentTabSnapshot = await chrome.tabs.get(currentTabId);
      effectiveCurrentUrl = currentTabSnapshot?.url?.trim() ?? '';
    } catch {
      // Ignore tab lookup failure
    }
  }

  const currentNormalizedUrl = effectiveCurrentUrl
    ? normalizeUrlForCache(effectiveCurrentUrl)
    : '';

  // 0. 特例分流｜可搜索门户首页（searchable_portal）首次拦截：原地刷新重搜（最多豁免 1 次）
  if (
    current.mode === 'focusing' &&
    current.session &&
    effectiveCurrentUrl &&
    currentNormalizedUrl &&
    canReloadPortalPage(
      effectiveCurrentUrl,
      current.session,
      settings.highRiskDomains,
    )
  ) {
    if (
      currentTabId !== undefined &&
      typeof chrome !== 'undefined' &&
      chrome.alarms?.clear
    ) {
      try {
        await chrome.alarms.clear(buildSnoozeAlarmName(currentTabId));
      } catch {
        // Ignore alarm clear failure
      }
    }

    const runtimeState = await updateRuntimeState((prev) => {
      if (prev.mode !== 'focusing' || !prev.session) {
        return prev;
      }

      const shouldCountPullBack =
        !prev.session.lastShieldCountedUrl &&
        (prev.session.consecutiveOffTrackCount > 0 ||
           Boolean(prev.session.lastOffTrackNormalizedUrl));

      const nextSnoozedTabs =
        currentTabId !== undefined
          ? omitNumericRecordKey(prev.session.snoozedTabs, currentTabId)
          : prev.session.snoozedTabs;
      const nextSnoozedMeta =
        currentTabId !== undefined
          ? omitNumericRecordKey(prev.session.snoozedTabMeta, currentTabId)
          : prev.session.snoozedTabMeta;

      const prevRefreshCount =
        prev.session.portalRefreshCountByUrl?.[currentNormalizedUrl] ?? 0;

      const {
        lastOffTrackNormalizedUrl: _dropOffTrack,
        lastShieldCountedUrl: _dropCounted,
        snoozedTabMeta: _dropMeta,
        ...restSession
      } = prev.session;

      return {
        mode: 'focusing',
        session: {
          ...restSession,
          consecutiveOffTrackCount: 0,
          nudgeCount: shouldCountPullBack
            ? prev.session.nudgeCount + 1
            : prev.session.nudgeCount,
          portalRefreshCountByUrl: {
            ...(prev.session.portalRefreshCountByUrl ?? {}),
            [currentNormalizedUrl]: Math.max(1, prevRefreshCount + 1),
          },
          snoozedTabs: nextSnoozedTabs,
          ...(nextSnoozedMeta && Object.keys(nextSnoozedMeta).length > 0
            ? { snoozedTabMeta: nextSnoozedMeta }
            : {}),
        },
      };
    });

    if (
      currentTabId !== undefined &&
      typeof chrome !== 'undefined' &&
      typeof chrome.tabs?.reload === 'function'
    ) {
      try {
        await chrome.tabs.reload(currentTabId);
      } catch {
        // Ignore reload error if tab was closed concurrently
      }
    }

    return {
      strategy: 'reload_portal_home',
      ...(currentTabId !== undefined ? { targetTabId: currentTabId } : {}),
      runtimeState,
    };
  }

  const resetOffTrackAfterFallback = async (options?: {
    closedOffTrackTabId?: number;
    deadOnTrackTabId?: number;
  }): Promise<RuntimeState> => {
    if (current.mode !== 'focusing' || !current.session) {
      return current;
    }

    return updateRuntimeState((prev) => {
      if (prev.mode !== 'focusing' || !prev.session) {
        return prev;
      }

      const shouldCountPullBack =
        !prev.session.lastShieldCountedUrl &&
        (prev.session.consecutiveOffTrackCount > 0 ||
          Boolean(prev.session.lastOffTrackNormalizedUrl));

      const closedTabId = options?.closedOffTrackTabId;
      const nextTabLastUrl =
        closedTabId !== undefined
          ? omitNumericRecordKey(prev.session.tabLastOnTrackUrl, closedTabId)
          : prev.session.tabLastOnTrackUrl;
      const nextSnoozedTabs =
        closedTabId !== undefined
          ? omitNumericRecordKey(prev.session.snoozedTabs, closedTabId)
          : prev.session.snoozedTabs;
      const nextSnoozedMeta =
        closedTabId !== undefined
          ? omitNumericRecordKey(prev.session.snoozedTabMeta, closedTabId)
          : prev.session.snoozedTabMeta;

      const {
        lastOffTrackNormalizedUrl: _dropOffTrack,
        lastShieldCountedUrl: _dropCounted,
        lastOnTrackTabId: prevLastOnTrackTabId,
        snoozedTabMeta: _dropMeta,
        ...restSession
      } = prev.session;

      const keepLastOnTrackTabId =
        prevLastOnTrackTabId !== undefined &&
        prevLastOnTrackTabId !== options?.deadOnTrackTabId &&
        prevLastOnTrackTabId !== closedTabId;

      return {
        mode: 'focusing',
        session: {
          ...restSession,
          consecutiveOffTrackCount: 0,
          nudgeCount: shouldCountPullBack
            ? prev.session.nudgeCount + 1
            : prev.session.nudgeCount,
          ...(keepLastOnTrackTabId
            ? { lastOnTrackTabId: prevLastOnTrackTabId }
            : {}),
          tabLastOnTrackUrl: nextTabLastUrl,
          snoozedTabs: nextSnoozedTabs,
          ...( nextSnoozedMeta && Object.keys(nextSnoozedMeta).length > 0
            ? { snoozedTabMeta: nextSnoozedMeta }
            : {}),
        },
      };
    });
  };

  // 1. 情形 A：同 Tab 跑偏（存在 tabLastOnTrackUrl[currentTabId] 且归一化后不等于当前跑偏页 URL）
  if (
    current.mode === 'focusing' &&
    current.session &&
    currentTabId !== undefined
  ) {
    const prevOnTrackUrl = current.session.tabLastOnTrackUrl[currentTabId];
    if (typeof prevOnTrackUrl === 'string' && prevOnTrackUrl.trim().length > 0) {
      const prevNormalizedUrl = normalizeUrlForCache(prevOnTrackUrl);
      if (
        prevNormalizedUrl &&
        (!currentNormalizedUrl || prevNormalizedUrl !== currentNormalizedUrl)
      ) {
        if (typeof chrome !== 'undefined' && chrome.tabs?.update) {
          await chrome.tabs.update(currentTabId, { url: prevOnTrackUrl });
        }
        const runtimeState = await resetOffTrackAfterFallback();
        return {
          strategy: 'same_tab_previous_url',
          targetUrl: prevOnTrackUrl,
          targetTabId: currentTabId,
          runtimeState,
        };
      }
    }
  }

  // 2. 情形 B：跨 Tab 跑偏（存在存活的 lastOnTrackTabId !== currentTabId）
  let deadOnTrackTabId: number | undefined;
  if (current.mode === 'focusing' && current.session) {
    const candidateTabId = current.session.lastOnTrackTabId;
    if (
      candidateTabId !== undefined &&
      candidateTabId !== currentTabId &&
      typeof chrome !== 'undefined' &&
      chrome.tabs?.get
    ) {
      let targetTab: chrome.tabs.Tab | undefined;
      try {
        targetTab = await chrome.tabs.get(candidateTabId);
      } catch {
        deadOnTrackTabId = candidateTabId;
      }

      if (targetTab && typeof targetTab.id === 'number') {
        if (chrome.tabs?.update) {
          await chrome.tabs.update(targetTab.id, { active: true });
        }
        if (
          typeof targetTab.windowId === 'number' &&
          chrome.windows?.update
        ) {
          try {
            await chrome.windows.update(targetTab.windowId, { focused: true });
          } catch {
            // Ignore window focus failures in non-windowed environments
          }
        }

        if (currentTabId !== undefined) {
          if (chrome.alarms?.clear) {
            try {
              await chrome.alarms.clear(buildSnoozeAlarmName(currentTabId));
            } catch {
              // Ignore alarm clear failure
            }
          }
          if (chrome.tabs?.remove) {
            try {
              await chrome.tabs.remove(currentTabId);
            } catch {
              // Ignore if tab was already closed
            }
          }
        }

        const runtimeState = await resetOffTrackAfterFallback({
          closedOffTrackTabId: currentTabId,
        });

        return {
          strategy: 'switch_to_on_track_tab',
          targetTabId: targetTab.id,
          ...(targetTab.url ? { targetUrl: targetTab.url } : {}),
          runtimeState,
        };
      }

      deadOnTrackTabId = candidateTabId;
    }
  }

  // 3. 情形 C：尚无任何存活正事记录（或原正事 Tab 已关闭降级）
  // 3.1 优先尝试原标签页后退一级（回到跑偏前的上一页面）
  if (
    currentTabId !== undefined &&
    typeof chrome !== 'undefined' &&
    typeof chrome.tabs?.goBack === 'function'
  ) {
    try {
      await chrome.tabs.goBack(currentTabId);
      const runtimeState = await resetOffTrackAfterFallback(
        deadOnTrackTabId !== undefined ? { deadOnTrackTabId } : undefined,
      );
      return {
        strategy: 'history_go_back',
        targetTabId: currentTabId,
        runtimeState,
      };
    } catch {
      // 当前 Tab 无后退历史（例如新开标签页直达跑偏页），降级走关页或新标签页兜底
    }
  }

  // 3.2 退无可退：若当前窗口存在多个 Tab 则直接关闭跑偏 Tab（不误关整个窗口）；仅剩最后 1 个 Tab 则回退至 chrome://newtab
  if (currentTabId !== undefined && typeof chrome !== 'undefined') {
    if (!currentTabSnapshot && typeof chrome.tabs?.get === 'function') {
      try {
        currentTabSnapshot = await chrome.tabs.get(currentTabId);
      } catch {
        // Ignore lookup error
      }
    }

    let tabsInWindowCount = 0;
    if (typeof chrome.tabs?.query === 'function') {
      try {
        const winId = currentTabSnapshot?.windowId;
        const queried =
          typeof winId === 'number'
            ? await chrome.tabs.query({ windowId: winId })
            : await chrome.tabs.query({ currentWindow: true });
        tabsInWindowCount =
          typeof winId === 'number'
            ? queried.filter(
                (tab) => tab.windowId === undefined || tab.windowId === winId,
              ).length
            : queried.length;
      } catch {
        tabsInWindowCount = 0;
      }
    }

    if (tabsInWindowCount > 1 && typeof chrome.tabs?.remove === 'function') {
      if (chrome.alarms?.clear) {
        try {
          await chrome.alarms.clear(buildSnoozeAlarmName(currentTabId));
        } catch {
          // Ignore alarm clear error
        }
      }
      try {
        await chrome.tabs.remove(currentTabId);
        const runtimeState = await resetOffTrackAfterFallback({
          closedOffTrackTabId: currentTabId,
          ...(deadOnTrackTabId !== undefined ? { deadOnTrackTabId } : {}),
        });
        return {
          strategy: 'close_or_newtab',
          targetTabId: currentTabId,
          runtimeState,
        };
      } catch {
        // 若关闭失败则继续回退至 chrome://newtab
      }
    }
  }

  const newTabUrl = 'chrome://newtab';
  if (
    currentTabId !== undefined &&
    typeof chrome !== 'undefined' &&
    chrome.tabs?.update
  ) {
    await chrome.tabs.update(currentTabId, { url: newTabUrl });
  } else if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    await chrome.tabs.create({ url: newTabUrl });
  }

  const runtimeState = await resetOffTrackAfterFallback(
    deadOnTrackTabId !== undefined ? { deadOnTrackTabId } : undefined,
  );

  return {
    strategy: 'close_or_newtab',
    targetUrl: newTabUrl,
    ...(currentTabId !== undefined ? { targetTabId: currentTabId } : {}),
    runtimeState,
  };
}

/**
 * 「这页算正事」：加入本次会话临时白名单，记入 onTrackRefs 与 Tab 正事历史，
 * 清零连续跑偏计数并清理该 Tab 的 Snooze 状态与定时器
 */
export async function whitelistCurrentPage(
  tabId: number | undefined,
  payload: { url: string; title: string },
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; normalizedUrl: string }> {
  const { runtimeState: current } = await reconcileExpiredState(now);
  const normalizedUrl = normalizeUrlForCache(payload.url);

  if (!normalizedUrl) {
    throw new Error('无效的页面 URL');
  }

  if (current.mode !== 'focusing' || !current.session) {
    return { runtimeState: current, normalizedUrl };
  }

  if (
    tabId !== undefined &&
    typeof chrome !== 'undefined' &&
    chrome.alarms?.clear
  ) {
    try {
      await chrome.alarms.clear(buildSnoozeAlarmName(tabId));
    } catch {
      // Ignore alarm clear error
    }
  }

  const runtimeState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }

    const prevSession = prev.session;
    const nextWhitelist = isUrlWhitelisted(
      prevSession.whitelistUrls,
      normalizedUrl,
    )
      ? prevSession.whitelistUrls
      : [...prevSession.whitelistUrls, normalizedUrl];

    const nextTabLastUrl =
      tabId !== undefined
        ? { ...prevSession.tabLastOnTrackUrl, [tabId]: payload.url }
        : prevSession.tabLastOnTrackUrl;

    const nextSnoozedTabs =
      tabId !== undefined
        ? omitNumericRecordKey(prevSession.snoozedTabs, tabId)
        : prevSession.snoozedTabs;

    const nextSnoozedMeta =
      tabId !== undefined
        ? omitNumericRecordKey(prevSession.snoozedTabMeta, tabId)
        : prevSession.snoozedTabMeta;

    const nextOffTrackReasons: Record<string, string> = {};
    if (prevSession.offTrackReasons) {
      for (const [k, v] of Object.entries(prevSession.offTrackReasons)) {
        if (k !== normalizedUrl) {
          nextOffTrackReasons[k] = v;
        }
      }
    }

    const {
      lastOffTrackNormalizedUrl: _dropOffTrack,
      lastShieldCountedUrl: _dropCounted,
      offTrackReasons: _dropReasons,
      snoozedTabMeta: _dropMeta,
      ...restSession
    } = prevSession;

    return {
      mode: 'focusing',
      session: {
        ...restSession,
        consecutiveOffTrackCount: 0,
        ...(tabId !== undefined ? { lastOnTrackTabId: tabId } : {}),
        tabLastOnTrackUrl: nextTabLastUrl,
        whitelistUrls: nextWhitelist,
        snoozedTabs: nextSnoozedTabs,
        ...(nextSnoozedMeta && Object.keys(nextSnoozedMeta).length > 0
          ? { snoozedTabMeta: nextSnoozedMeta }
          : {}),
        ...(Object.keys(nextOffTrackReasons).length > 0
          ? { offTrackReasons: nextOffTrackReasons }
          : {}),
        onTrackRefs: upsertOnTrackRef(
          prevSession.onTrackRefs,
          payload.title,
          normalizedUrl,
          now,
        ),
      },
    };
  });

  return { runtimeState, normalizedUrl };
}

/**
 * 「再看 2 分钟」（Snooze）：
 * 持久化写入 session.snoozedTabs[tabId] 与原跑偏页元数据，并使用 per-tab chrome.alarms 定时复弹
 */
export async function snoozeCurrentPage(
  tabId: number | undefined,
  payload: { url: string; durationSec?: number; reason?: string },
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; snoozeUntil: number }> {
  if (tabId === undefined) {
    throw new Error('无法识别当前标签页，无法暂停提醒');
  }

  const [{ runtimeState: current }, settings] = await Promise.all([
    reconcileExpiredState(now),
    getUserSettings(),
  ]);

  if (current.mode !== 'focusing' || !current.session) {
    throw new Error('当前未处于专注状态，无法暂停提醒');
  }

  const normalizedUrl = normalizeUrlForCache(payload.url);
  if (!normalizedUrl) {
    throw new Error('无效的页面 URL');
  }

  const rawDurationSec = payload.durationSec ?? settings.preferences.snoozeSec;
  const effectiveDurationSec =
    Number.isFinite(rawDurationSec) && rawDurationSec > 0
      ? rawDurationSec
      : DEFAULT_PREFERENCES.snoozeSec;

  const snoozeUntil = now + Math.round(effectiveDurationSec * 1_000);

  const runtimeState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }

    const prevSession = prev.session;
    const resolvedReason =
      payload.reason?.trim() ||
      prevSession.offTrackReasons?.[normalizedUrl] ||
      '暂时放行时间已到，请回到当前专注意图';

    const { lastShieldCountedUrl: prevCounted, ...restSession } = prevSession;

    return {
      mode: 'focusing',
      session: {
        ...restSession,
        ...(prevCounted && prevCounted !== normalizedUrl
          ? { lastShieldCountedUrl: prevCounted }
          : {}),
        snoozedTabs: {
          ...prevSession.snoozedTabs,
          [tabId]: snoozeUntil,
        },
        snoozedTabMeta: {
          ...(prevSession.snoozedTabMeta ?? {}),
          [tabId]: {
            normalizedUrl,
            reason: resolvedReason,
            snoozeUntil,
          },
        },
      },
    };
  });

  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    await chrome.alarms.create(buildSnoozeAlarmName(tabId), {
      when: snoozeUntil,
    });
  }

  return { runtimeState, snoozeUntil };
}

/**
 * 仅在 idle 态下检查 URL 是否需要弹出高危站点意图卡或冷启动首个网页询问卡
 */
export async function checkIdleHighRisk(
  url: string,
  now: number = Date.now(),
): Promise<{
  shouldPromptIntent: boolean;
  matchedDomain?: string;
  shouldPromptStartup: boolean;
  expired: boolean;
  runtimeState: RuntimeState;
  expiredFocusSession?: SessionState;
}> {
  const { runtimeState, expired, expiredFocusSession } =
    await reconcileExpiredState(now);
  if (runtimeState.mode !== 'idle') {
    return {
      shouldPromptIntent: false,
      shouldPromptStartup: false,
      expired,
      runtimeState,
    };
  }

  const settings = await getUserSettings();

  if (!isHttpUrl(url) || isPrivacyUrl(url, settings.customPrivacyRules)) {
    return {
      shouldPromptIntent: false,
      shouldPromptStartup: false,
      expired,
      runtimeState,
      ...(expiredFocusSession ? { expiredFocusSession } : {}),
    };
  }

  const matchedDomain = matchHighRiskDomain(url, settings.highRiskDomains);
  const shouldPromptStartup = Boolean(
    runtimeState.pendingStartupPrompt &&
      (settings.preferences.startupPromptMode ?? 'first_web_page') ===
        'first_web_page',
  );

  return {
    shouldPromptIntent: Boolean(matchedDomain),
    ...(matchedDomain ? { matchedDomain } : {}),
    shouldPromptStartup,
    expired,
    runtimeState,
    ...(expiredFocusSession ? { expiredFocusSession } : {}),
  };
}

function buildStatusPillPayload(
  session: SessionState,
  indicator: StatusPillIndicator,
  reason?: string,
): StatusPillPayload {
  return {
    indicator,
    intent: session.intent,
    startedAt: session.startedAt,
    ...(session.endAt !== undefined ? { endAt: session.endAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

function upsertOnTrackRef(
  existing: readonly OnTrackRef[],
  title: string,
  normalizedUrl: string,
  visitedAt: number,
): OnTrackRef[] {
  const cleanTitle = title.trim() || normalizedUrl;
  const foundIdx = existing.findIndex(
    (item) => normalizeUrlForCache(item.url) === normalizedUrl,
  );

  if (foundIdx === -1) {
    return [
      ...existing,
      {
        title: cleanTitle,
        url: normalizedUrl,
        visitedAt,
      },
    ];
  }

  return existing.map((item, idx) => {
    if (idx !== foundIdx) return item;
    if (item.title === item.url && cleanTitle !== normalizedUrl) {
      return { ...item, title: cleanTitle };
    }
    return item;
  });
}

/**
 * 核心三层页面检测漏斗（Layer 1 隐私直通 -> Layer 2 会话特权与缓存 -> Layer 3 BYOK AI 判定）
 */
export async function evaluatePageCheck(
  tabId: number | undefined,
  payload: CheckPageRequestPayload,
  now?: number,
): Promise<CheckPageResponsePayload> {
  const checkNow = now ?? Date.now();
  const [{ runtimeState }, settings] = await Promise.all([
    reconcileExpiredState(checkNow),
    getUserSettings(),
  ]);

  // 0. 非 focusing 态直接放行无干预
  if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
    return {
      layer: 'privacy',
      intervention: 'none',
    };
  }

  // 1. Layer 1｜隐私直通层
  if (isPrivacyUrl(payload.url, settings.customPrivacyRules)) {
    return {
      layer: 'privacy',
      intervention: 'none',
    };
  }

  const sessionSnapshot = runtimeState.session;
  const normalizedUrl = normalizeUrlForCache(payload.url);
  const classification = classifyPage(payload.url, settings.highRiskDomains);
  const isFeedPage =
    classification.isFeed ||
    payload.pageType === 'feed' ||
    (classification.isHighRisk && payload.pageType === 'homepage') ||
    Boolean(payload.isFeedRecheck);

  // 2. Layer 2｜缓存与特权层：依次检查 snoozedTabs -> whitelistUrls -> 非信息流 passedUrlCache
  if (tabId !== undefined) {
    const snoozeUntil = sessionSnapshot.snoozedTabs[tabId];
    if (typeof snoozeUntil === 'number' && snoozeUntil > checkNow) {
      return {
        layer: 'snooze',
        pill: buildStatusPillPayload(
          sessionSnapshot,
          'on_track',
          '暂停提醒倒计时中',
        ),
        intervention: 'none',
      };
    }
  }

  const isWhitelisted = sessionSnapshot.whitelistUrls.some(
    (entry) =>
      entry === normalizedUrl || normalizeUrlForCache(entry) === normalizedUrl,
  );
  if (isWhitelisted) {
    const verdict: VerdictRecord = {
      status: 'on_track',
      reason: '已标记为本次会话正事',
      judgedAt: checkNow,
    };
    return {
      layer: 'whitelist',
      verdict,
      pill: buildStatusPillPayload(sessionSnapshot, 'on_track', verdict.reason),
      intervention: 'none',
    };
  }

  if (!isFeedPage) {
    const cached = sessionSnapshot.passedUrlCache[normalizedUrl];
    if (
      cached &&
      (cached.status === 'on_track' ||
        (cached.status === 'uncertain' && !cached.degraded))
    ) {
      let activeSession = sessionSnapshot;
      if (cached.status === 'on_track') {
        const updated = await updateRuntimeState((prev) => {
          if (
            prev.mode !== 'focusing' ||
            !prev.session ||
            prev.session.id !== sessionSnapshot.id
          ) {
            return prev;
          }
          const {
            lastOffTrackNormalizedUrl: _dropOffTrack,
            lastShieldCountedUrl: _dropCounted,
            ...restSession
          } = prev.session;
          const nextTabLast =
            tabId !== undefined
              ? { ...prev.session.tabLastOnTrackUrl, [tabId]: payload.url }
              : prev.session.tabLastOnTrackUrl;
          return {
            mode: 'focusing',
            session: {
              ...restSession,
              consecutiveOffTrackCount: 0,
              ...(tabId !== undefined ? { lastOnTrackTabId: tabId } : {}),
              tabLastOnTrackUrl: nextTabLast,
            },
          };
        });
        if (updated.session) {
          activeSession = updated.session;
        }
      }

      return {
        layer: 'cache',
        verdict: cached,
        pill: buildStatusPillPayload(activeSession, 'on_track', cached.reason),
        intervention: 'none',
      };
    }
  }

  // 3. Layer 3｜AI 语义判定层
  const effectivePageType: DetectedPageType = payload.isFeedRecheck
    ? 'feed'
    : payload.pageType || classification.pageType;

  const provider = createAiJudgeProvider(settings.api, {
    now: () => now ?? Date.now(),
  });

  const verdict = await provider.judge({
    intent: sessionSnapshot.intent,
    url: sanitizeUrlForLlm(payload.url),
    title: payload.title,
    pageType: effectivePageType,
    snippet: payload.snippet,
    ...(classification.homePolicy
      ? { homePolicy: classification.homePolicy }
      : {}),
  });

  let sessionStillMatches = false;
  let computedOffTrackCount = 0;

  const nextRuntimeState = await updateRuntimeState((prev) => {
    if (
      prev.mode !== 'focusing' ||
      !prev.session ||
      prev.session.id !== sessionSnapshot.id ||
      prev.session.intent !== sessionSnapshot.intent
    ) {
      return prev;
    }

    sessionStillMatches = true;
    const prevSession = prev.session;

    if (verdict.status === 'on_track') {
      const {
        lastOffTrackNormalizedUrl: _dropOffTrack,
        lastShieldCountedUrl: _dropCounted,
        ...restSession
      } = prevSession;
      const nextTabLast =
        tabId !== undefined
          ? { ...prevSession.tabLastOnTrackUrl, [tabId]: payload.url }
          : prevSession.tabLastOnTrackUrl;
      const nextPassedCache = isFeedPage
        ? prevSession.passedUrlCache
        : { ...prevSession.passedUrlCache, [normalizedUrl]: verdict };

      return {
        mode: 'focusing',
        session: {
          ...restSession,
          consecutiveOffTrackCount: 0,
          ...(tabId !== undefined ? { lastOnTrackTabId: tabId } : {}),
          tabLastOnTrackUrl: nextTabLast,
          passedUrlCache: nextPassedCache,
          onTrackRefs: upsertOnTrackRef(
            prevSession.onTrackRefs,
            payload.title,
            normalizedUrl,
            verdict.judgedAt,
          ),
        },
      };
    }

    if (verdict.status === 'uncertain') {
      // degraded 降级结果不写入 passedUrlCache，方便用户补好 Key 或恢复网络后自动重检
      if (isFeedPage || verdict.degraded) {
        return prev;
      }
      return {
        mode: 'focusing',
        session: {
          ...prevSession,
          passedUrlCache: {
            ...prevSession.passedUrlCache,
            [normalizedUrl]: verdict,
          },
        },
      };
    }

    // verdict.status === 'off_track'：同一归一化 URL 不重复叠加连续跑偏计数
    const isSameOffTrackUrl =
      prevSession.lastOffTrackNormalizedUrl === normalizedUrl &&
      prevSession.consecutiveOffTrackCount > 0;

    const nextOffTrackCount = isSameOffTrackUrl
      ? prevSession.consecutiveOffTrackCount
      : prevSession.consecutiveOffTrackCount + 1;

    computedOffTrackCount = nextOffTrackCount;

    const shouldCountImmediateShield =
      nextOffTrackCount >= 2 &&
      prevSession.lastShieldCountedUrl !== normalizedUrl;

    return {
      mode: 'focusing',
      session: {
        ...prevSession,
        consecutiveOffTrackCount: nextOffTrackCount,
        lastOffTrackNormalizedUrl: normalizedUrl,
        ...(shouldCountImmediateShield
          ? {
              nudgeCount: prevSession.nudgeCount + 1,
              lastShieldCountedUrl: normalizedUrl,
            }
          : {}),
        offTrackReasons: {
          ...(prevSession.offTrackReasons ?? {}),
          [normalizedUrl]: verdict.reason,
        },
      },
    };
  });

  if (
    !sessionStillMatches ||
    nextRuntimeState.mode !== 'focusing' ||
    !nextRuntimeState.session
  ) {
    return {
      layer: 'llm',
      verdict,
      intervention: 'none',
    };
  }

  const activeSession = nextRuntimeState.session;

  if (verdict.status === 'on_track') {
    return {
      layer: 'llm',
      verdict,
      pill: buildStatusPillPayload(activeSession, 'on_track', verdict.reason),
      intervention: 'none',
    };
  }

  if (verdict.status === 'uncertain') {
    const indicator: StatusPillIndicator = verdict.degraded
      ? 'degraded'
      : 'on_track';
    return {
      layer: 'llm',
      verdict,
      pill: buildStatusPillPayload(activeSession, indicator, verdict.reason),
      intervention: 'none',
    };
  }

  const isShield = computedOffTrackCount >= 2;
  const intervention: InterventionAction = isShield
    ? 'fullscreen_shield'
    : 'soft_nudge';
  const canReloadPortal = canReloadPortalPage(
    payload.url,
    activeSession,
    settings.highRiskDomains,
  );

  return {
    layer: 'llm',
    verdict,
    pill: buildStatusPillPayload(activeSession, 'off_track', verdict.reason),
    intervention,
    canReloadPortal,
    ...(isShield
      ? { shieldTrigger: 'consecutive_off_track' }
      : { softNudgeSec: settings.preferences.softNudgeSec }),
  };
}

function buildChatCompletionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/g, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

async function extractApiErrorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    if (
      body &&
      typeof body === 'object' &&
      body.error &&
      typeof body.error === 'object'
    ) {
      const errObj = body.error as Record<string, unknown>;
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim().slice(0, 140);
      }
    }
    if (typeof body?.message === 'string' && body.message.trim()) {
      return body.message.trim().slice(0, 140);
    }
  } catch {
    // Ignore non-JSON error body
  }
  return '';
}

function formatHttpStatusError(status: number, detail: string): string {
  const suffix = detail ? `（${detail}）` : '';
  if (status === 401) {
    return `401 Key 无效或未授权${suffix}`;
  }
  if (status === 403) {
    return `403 访问被拒绝或无该模型权限${suffix}`;
  }
  if (status === 404) {
    return `404 模型不存在或 Base URL 路径错误${suffix}`;
  }
  if (status === 429) {
    return `429 请求频率受限或账户额度不足${suffix}`;
  }
  if (status >= 500) {
    return `${status} 模型服务商接口异常${suffix}`;
  }
  return `HTTP ${status} 请求失败${suffix}`;
}

/**
 * BYOK 模型最小 Chat Completions 探针请求（必须在后台执行以规避页面 CORS，硬超时 5 秒）
 */
export async function testApiConnection(
  api: ApiConfig,
  timeoutMs: number = API_TEST_TIMEOUT_MS,
): Promise<TestConnectionResult> {
  const baseUrl = api.baseUrl.trim();
  const apiKey = api.apiKey.trim();
  const model = api.model.trim();

  if (!baseUrl) {
    return { connected: false, error: '请填写 Base URL' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    return {
      connected: false,
      error: 'Base URL 格式无效，需以 http:// 或 https:// 开头',
    };
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      connected: false,
      error: 'Base URL 协议必须为 http:// 或 https://',
    };
  }

  if (!apiKey) {
    return { connected: false, error: '请填写 API Key' };
  }

  if (!model) {
    return { connected: false, error: '请填写 Model Name' };
  }

  const endpoint = buildChatCompletionsUrl(baseUrl);
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 5,
      }),
      signal: controller.signal,
    });

    const latencyMs = Math.max(1, Date.now() - startedAt);

    if (!response.ok) {
      const detail = await extractApiErrorDetail(response);
      return {
        connected: false,
        statusCode: response.status,
        latencyMs,
        error: formatHttpStatusError(response.status, detail),
      };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch {
      return {
        connected: false,
        latencyMs,
        error: '接口返回非 JSON 内容，请确认 Base URL 指向 OpenAI 兼容 API（通常以 /v1 结尾）',
      };
    }

    if (
      typeof data !== 'object' ||
      data === null ||
      !Array.isArray((data as Record<string, unknown>).choices)
    ) {
      return {
        connected: false,
        latencyMs,
        error: '返回结构不符合 Chat Completions 规范，请检查 Base URL',
      };
    }

    const payload = data as Record<string, unknown>;
    const resolvedModel =
      typeof payload.model === 'string' && payload.model.trim()
        ? payload.model.trim()
        : model;

    return {
      connected: true,
      latencyMs,
      model: resolvedModel,
    };
  } catch (error) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const isAbort =
      controller.signal.aborted ||
      (error instanceof Error && error.name === 'AbortError');

    if (isAbort) {
      return {
        connected: false,
        latencyMs,
        error: `网络超时（超过 ${Math.round(timeoutMs / 1000)} 秒未响应），请检查网络或 Base URL`,
      };
    }

    const detail = error instanceof Error ? error.message : '';
    return {
      connected: false,
      latencyMs,
      error: detail
        ? `网络连接失败（${detail}）`
        : '网络连接失败，请检查 Base URL 或网络环境',
    };
  } finally {
    clearTimeout(timer);
  }
}
