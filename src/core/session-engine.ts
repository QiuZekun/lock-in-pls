import { MAX_RECENT_INTENTS } from '../constants/defaults';
import type {
  CheckPageRequestPayload,
  CheckPageResponsePayload,
  DetectedPageType,
  InterventionAction,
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
  VerdictRecord,
} from '../types/state';
import { createAiJudgeProvider } from './llm';
import { isPrivacyUrl } from './privacy';
import {
  appendSessionLog,
  getRuntimeState,
  getUserSettings,
  setRuntimeState,
  updateRuntimeState,
  updateUserSettings,
} from './storage';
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

async function clearSessionAlarms(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.alarms?.clear) {
    return;
  }
  await Promise.all([
    chrome.alarms.clear(ALARM_NAMES.FOCUS_END),
    chrome.alarms.clear(ALARM_NAMES.LEISURE_END),
    chrome.alarms.clear(ALARM_NAMES.BADGE_TICK),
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

/**
 * MV3 Service Worker 休眠恢复兜底：
 * 检查专注倒计时 endAt 或休闲倒计时 leisureEndAt 是否在休眠期间已过期，到期则自动归位 idle
 */
export async function reconcileExpiredState(
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; expired: boolean }> {
  const current = await getRuntimeState();

  const focusExpired =
    current.mode === 'focusing' &&
    current.session?.endAt !== undefined &&
    current.session.endAt <= now;

  const leisureExpired =
    current.mode === 'leisure' &&
    current.leisureEndAt !== undefined &&
    current.leisureEndAt <= now;

  if (focusExpired || leisureExpired) {
    await clearSessionAlarms();
    const runtimeState = await setRuntimeState({ mode: 'idle' });
    await syncExtensionBadge(runtimeState, now);
    return { runtimeState, expired: true };
  }

  return { runtimeState: current, expired: false };
}

/**
 * 获取当前完整状态快照（自动执行过期归位与 Badge 同步）
 */
export async function getStateSnapshot(
  now: number = Date.now(),
): Promise<{ snapshot: StateSnapshot; expired: boolean }> {
  const [{ runtimeState, expired }, settings] = await Promise.all([
    reconcileExpiredState(now),
    getUserSettings(),
  ]);
  await syncExtensionBadge(runtimeState, now);
  return {
    snapshot: { runtimeState, settings },
    expired,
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

  const runtimeState = await updateRuntimeState((prev) => {
    if (prev.mode !== 'focusing' || !prev.session) {
      return prev;
    }
    const { lastOffTrackNormalizedUrl: _drop, ...restSession } = prev.session;
    return {
      mode: 'focusing',
      session: {
        ...restSession,
        intent: trimmedIntent,
        consecutiveOffTrackCount: 0,
        passedUrlCache: {},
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
}

/**
 * 完成专注任务并回到 idle；若携带 takeaway 或 refs（且未跳过收尾），按结构写入 SessionLog
 */
export async function completeFocus(
  payload?: CompleteFocusPayload,
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; log?: SessionLog }> {
  const current = await getRuntimeState();
  let log: SessionLog | undefined;

  if (
    current.mode === 'focusing' &&
    current.session &&
    !payload?.skipWrapUp &&
    (payload?.takeaway !== undefined || payload?.refs !== undefined)
  ) {
    const endedAt = Math.max(now, current.session.startedAt);
    const durationMin = Math.max(
      1,
      Math.round((endedAt - current.session.startedAt) / 60_000),
    );
    const defaultRefs: SessionLogRef[] = current.session.onTrackRefs.map(
      ({ title, url }) => ({ title, url }),
    );

    log = {
      id: current.session.id,
      intent: current.session.intent,
      startedAt: current.session.startedAt,
      endedAt,
      durationMin,
      takeaway: (payload.takeaway ?? '').trim(),
      refs: payload.refs
        ? payload.refs.map(({ title, url }) => ({ title, url }))
        : defaultRefs,
      nudgeCount: current.session.nudgeCount,
    };

    await appendSessionLog(log);
  }

  await clearSessionAlarms();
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
 * 开启纯休闲放行模式（到期通过 chrome.alarms 自动回到 idle）
 */
export async function startLeisure(
  durationMin: number,
  now: number = Date.now(),
): Promise<RuntimeState> {
  if (!Number.isFinite(durationMin) || durationMin <= 0) {
    throw new Error('休闲时长必须为大于 0 的分钟数');
  }

  const leisureEndAt = now + Math.round(durationMin * 60_000);
  await clearSessionAlarms();

  if (typeof chrome !== 'undefined' && chrome.alarms?.create) {
    await chrome.alarms.create(ALARM_NAMES.LEISURE_END, { when: leisureEndAt });
  }

  const runtimeState = await setRuntimeState({
    mode: 'leisure',
    leisureEndAt,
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
 * 处理 chrome.alarms 到期回调
 */
export async function handleSessionAlarm(
  alarmName: string,
  now: number = Date.now(),
): Promise<{ runtimeState: RuntimeState; expired: boolean }> {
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
  if (!result.expired) {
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

  return result;
}

/**
 * 仅在 idle 态下检查 URL 是否命中高危站点列表
 */
export async function checkIdleHighRisk(
  url: string,
  now: number = Date.now(),
): Promise<{
  shouldPromptIntent: boolean;
  matchedDomain?: string;
  expired: boolean;
  runtimeState: RuntimeState;
}> {
  const { runtimeState, expired } = await reconcileExpiredState(now);
  if (runtimeState.mode !== 'idle') {
    return {
      shouldPromptIntent: false,
      expired,
      runtimeState,
    };
  }

  const settings = await getUserSettings();
  const matchedDomain = matchHighRiskDomain(url, settings.highRiskDomains);

  return {
    shouldPromptIntent: Boolean(matchedDomain),
    ...(matchedDomain ? { matchedDomain } : {}),
    expired,
    runtimeState,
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
          const { lastOffTrackNormalizedUrl: _drop, ...restSession } =
            prev.session;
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
      const { lastOffTrackNormalizedUrl: _drop, ...restSession } = prevSession;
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

    return {
      mode: 'focusing',
      session: {
        ...prevSession,
        consecutiveOffTrackCount: nextOffTrackCount,
        lastOffTrackNormalizedUrl: normalizedUrl,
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

  return {
    layer: 'llm',
    verdict,
    pill: buildStatusPillPayload(activeSession, 'off_track', verdict.reason),
    intervention,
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
