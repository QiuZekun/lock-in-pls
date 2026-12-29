import {
  DEFAULT_HIGH_RISK_DOMAINS,
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
  MAX_PENDING_WRAP_UP_QUEUE,
  MAX_SESSION_LOGS,
  STORAGE_KEYS,
} from '../constants/defaults';
import type {
  ApiConfig,
  HighRiskSitePolicy,
  HighRiskSiteRule,
  OnTrackRef,
  PillCorner,
  PillVisibilityMode,
  RuntimeMode,
  RuntimeState,
  SessionLog,
  SessionState,
  SnoozedTabMeta,
  StartupPromptMode,
  UserPreferences,
  UserSettings,
  UserSettingsPatch,
  VerdictRecord,
} from '../types/state';

export type { UserSettingsPatch };

const VALID_RUNTIME_MODES = new Set<RuntimeMode>(['idle', 'focusing', 'leisure']);
const VALID_PILL_CORNERS = new Set<PillCorner>([
  'top-left',
  'top-right',
  'bottom-left',
  'bottom-right',
]);
const VALID_PILL_VISIBILITY_MODES = new Set<PillVisibilityMode>([
  'always_on',
  'focus_only',
]);
const VALID_STARTUP_PROMPT_MODES = new Set<StartupPromptMode>([
  'off',
  'first_web_page',
  'startup_page',
]);
const VALID_HIGH_RISK_POLICIES = new Set<HighRiskSitePolicy>([
  'searchable_portal',
  'immersive_feed',
]);

const DEFAULT_POLICY_BY_DOMAIN = new Map<string, HighRiskSitePolicy>(
  DEFAULT_HIGH_RISK_DOMAINS.map((rule) => [
    rule.domain.toLowerCase(),
    rule.homePolicy ?? 'searchable_portal',
  ]),
);

function resolveDefaultHomePolicy(domain: string): HighRiskSitePolicy {
  const clean = domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return DEFAULT_POLICY_BY_DOMAIN.get(clean) ?? 'searchable_portal';
}

/** 进程内按存储键串行化锁，防止并发读改写产生覆盖竞态 */
const keyLocks = new Map<string, Promise<void>>();

export function getPendingKeyLockCount(): number {
  return keyLocks.size;
}

export function withKeyLock<T>(
  key: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = keyLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const cleanup: Promise<void> = next.then(
    () => {
      if (keyLocks.get(key) === cleanup) {
        keyLocks.delete(key);
      }
    },
    () => {
      if (keyLocks.get(key) === cleanup) {
        keyLocks.delete(key);
      }
    },
  );
  keyLocks.set(key, cleanup);
  return next;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneHighRiskRules(rules: HighRiskSiteRule[]): HighRiskSiteRule[] {
  return rules.map((rule) => ({
    domain: rule.domain,
    feedPaths: [...rule.feedPaths],
    homePolicy: VALID_HIGH_RISK_POLICIES.has(
      rule.homePolicy as HighRiskSitePolicy,
    )
      ? (rule.homePolicy as HighRiskSitePolicy)
      : resolveDefaultHomePolicy(rule.domain),
  }));
}

function sanitizeHighRiskRules(
  raw: unknown,
  fallback: HighRiskSiteRule[],
): HighRiskSiteRule[] {
  if (!Array.isArray(raw)) {
    return cloneHighRiskRules(fallback);
  }
  return raw
    .filter(
      (item): item is HighRiskSiteRule =>
        isPlainObject(item) &&
        typeof item.domain === 'string' &&
        Array.isArray(item.feedPaths),
    )
    .map((item) => ({
      domain: item.domain,
      feedPaths: item.feedPaths.filter((p): p is string => typeof p === 'string'),
      homePolicy: VALID_HIGH_RISK_POLICIES.has(
        item.homePolicy as HighRiskSitePolicy,
      )
        ? (item.homePolicy as HighRiskSitePolicy)
        : resolveDefaultHomePolicy(item.domain),
    }));
}

function sanitizeStringArray(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) {
    return [...fallback];
  }
  return raw.filter((item): item is string => typeof item === 'string');
}

function pickFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * 将存储中的原始配置或局部补丁与基准 UserSettings 安全深度合并，返回全新副本
 */
export function mergeUserSettings(
  raw: unknown,
  base: UserSettings = DEFAULT_USER_SETTINGS,
): UserSettings {
  const source = isPlainObject(raw) ? raw : {};
  const rawApi = isPlainObject(source.api) ? source.api : {};
  const rawPrefs = isPlainObject(source.preferences) ? source.preferences : {};

  return {
    api: {
      mode: rawApi.mode === 'byok' ? 'byok' : base.api.mode,
      baseUrl: typeof rawApi.baseUrl === 'string' ? rawApi.baseUrl : base.api.baseUrl,
      apiKey: typeof rawApi.apiKey === 'string' ? rawApi.apiKey : base.api.apiKey,
      model: typeof rawApi.model === 'string' ? rawApi.model : base.api.model,
    },
    highRiskDomains: sanitizeHighRiskRules(
      source.highRiskDomains,
      base.highRiskDomains,
    ),
    customPrivacyRules: sanitizeStringArray(
      source.customPrivacyRules,
      base.customPrivacyRules,
    ),
    presetIntents: sanitizeStringArray(source.presetIntents, base.presetIntents),
    recentIntents: sanitizeStringArray(source.recentIntents, base.recentIntents),
    preferences: {
      gracePeriodSec: pickFiniteNumber(
        rawPrefs.gracePeriodSec,
        base.preferences.gracePeriodSec,
      ),
      feedRecheckSec: pickFiniteNumber(
        rawPrefs.feedRecheckSec,
        base.preferences.feedRecheckSec,
      ),
      softNudgeSec: pickFiniteNumber(
        rawPrefs.softNudgeSec,
        base.preferences.softNudgeSec,
      ),
      snoozeSec: pickFiniteNumber(rawPrefs.snoozeSec, base.preferences.snoozeSec),
      enableWrapUp:
        typeof rawPrefs.enableWrapUp === 'boolean'
          ? rawPrefs.enableWrapUp
          : base.preferences.enableWrapUp,
      pillCorner:
        rawPrefs.pillCorner === undefined
          ? VALID_PILL_CORNERS.has(base.preferences.pillCorner as PillCorner)
            ? (base.preferences.pillCorner as PillCorner)
            : 'bottom-right'
          : VALID_PILL_CORNERS.has(rawPrefs.pillCorner as PillCorner)
            ? (rawPrefs.pillCorner as PillCorner)
            : 'bottom-right',
      pillVisibilityMode:
        rawPrefs.pillVisibilityMode === undefined
          ? VALID_PILL_VISIBILITY_MODES.has(
              base.preferences.pillVisibilityMode as PillVisibilityMode,
            )
            ? base.preferences.pillVisibilityMode
            : 'always_on'
          : VALID_PILL_VISIBILITY_MODES.has(
                rawPrefs.pillVisibilityMode as PillVisibilityMode,
              )
            ? (rawPrefs.pillVisibilityMode as PillVisibilityMode)
            : 'always_on',
      pillCollapsed:
        rawPrefs.pillCollapsed === undefined
          ? typeof base.preferences.pillCollapsed === 'boolean'
            ? base.preferences.pillCollapsed
            : false
          : typeof rawPrefs.pillCollapsed === 'boolean'
            ? rawPrefs.pillCollapsed
            : false,
      startupPromptMode:
        rawPrefs.startupPromptMode === undefined
          ? VALID_STARTUP_PROMPT_MODES.has(
              base.preferences.startupPromptMode as StartupPromptMode,
            )
            ? base.preferences.startupPromptMode
            : 'first_web_page'
          : VALID_STARTUP_PROMPT_MODES.has(
                rawPrefs.startupPromptMode as StartupPromptMode,
              )
            ? (rawPrefs.startupPromptMode as StartupPromptMode)
            : 'first_web_page',
    },
  };
}

/**
 * 将原始存储数据标准化为合法完整的 UserSettings（兼容旧版缺省字段与非法值回退默认）
 */
export function normalizeUserSettings(raw: unknown): UserSettings {
  return mergeUserSettings(raw, DEFAULT_USER_SETTINGS);
}

function cloneSessionState(raw: Record<string, unknown>): SessionState | undefined {
  if (
    typeof raw.id !== 'string' ||
    typeof raw.intent !== 'string' ||
    typeof raw.startedAt !== 'number' ||
    !Number.isFinite(raw.startedAt)
  ) {
    return undefined;
  }

  const tabLastOnTrackUrl: Record<number, string> = {};
  if (isPlainObject(raw.tabLastOnTrackUrl)) {
    for (const [k, v] of Object.entries(raw.tabLastOnTrackUrl)) {
      const tabId = Number(k);
      if (Number.isInteger(tabId) && typeof v === 'string') {
        tabLastOnTrackUrl[tabId] = v;
      }
    }
  }

  const tabLastOnTrackAt: Record<number, number> = {};
  if (isPlainObject(raw.tabLastOnTrackAt)) {
    for (const [k, v] of Object.entries(raw.tabLastOnTrackAt)) {
      const tabId = Number(k);
      if (
        Number.isInteger(tabId) &&
        typeof v === 'number' &&
        Number.isFinite(v)
      ) {
        tabLastOnTrackAt[tabId] = v;
      }
    }
  }

  const passedUrlCache: Record<string, VerdictRecord> = {};
  if (isPlainObject(raw.passedUrlCache)) {
    for (const [url, record] of Object.entries(raw.passedUrlCache)) {
      if (
        isPlainObject(record) &&
        (record.status === 'on_track' ||
          record.status === 'off_track' ||
          record.status === 'uncertain') &&
        typeof record.reason === 'string' &&
        typeof record.judgedAt === 'number'
      ) {
        passedUrlCache[url] = {
          status: record.status,
          reason: record.reason,
          judgedAt: record.judgedAt,
          ...(typeof record.degraded === 'boolean' ? { degraded: record.degraded } : {}),
        };
      }
    }
  }

  const snoozedTabs: Record<number, number> = {};
  if (isPlainObject(raw.snoozedTabs)) {
    for (const [k, v] of Object.entries(raw.snoozedTabs)) {
      const tabId = Number(k);
      if (Number.isInteger(tabId) && typeof v === 'number' && Number.isFinite(v)) {
        snoozedTabs[tabId] = v;
      }
    }
  }

  const snoozedTabMeta: Record<number, SnoozedTabMeta> = {};
  if (isPlainObject(raw.snoozedTabMeta)) {
    for (const [k, v] of Object.entries(raw.snoozedTabMeta)) {
      const tabId = Number(k);
      if (
        Number.isInteger(tabId) &&
        isPlainObject(v) &&
        typeof v.normalizedUrl === 'string' &&
        v.normalizedUrl.length > 0 &&
        typeof v.reason === 'string' &&
        typeof v.snoozeUntil === 'number' &&
        Number.isFinite(v.snoozeUntil)
      ) {
        snoozedTabMeta[tabId] = {
          normalizedUrl: v.normalizedUrl,
          reason: v.reason,
          snoozeUntil: v.snoozeUntil,
        };
      }
    }
  }

  const offTrackReasons: Record<string, string> = {};
  if (isPlainObject(raw.offTrackReasons)) {
    for (const [url, reason] of Object.entries(raw.offTrackReasons)) {
      if (url.length > 0 && typeof reason === 'string') {
        offTrackReasons[url] = reason;
      }
    }
  }

  const portalRefreshCountByUrl: Record<string, number> = {};
  if (isPlainObject(raw.portalRefreshCountByUrl)) {
    for (const [url, count] of Object.entries(raw.portalRefreshCountByUrl)) {
      if (
        url.length > 0 &&
        typeof count === 'number' &&
        Number.isFinite(count) &&
        count > 0
      ) {
        portalRefreshCountByUrl[url] = Math.floor(count);
      }
    }
  }

  const onTrackRefs: OnTrackRef[] = Array.isArray(raw.onTrackRefs)
    ? raw.onTrackRefs
        .filter(
          (item): item is OnTrackRef =>
            isPlainObject(item) &&
            typeof item.title === 'string' &&
            typeof item.url === 'string' &&
            typeof item.visitedAt === 'number',
        )
        .map((item) => ({
          title: item.title,
          url: item.url,
          visitedAt: item.visitedAt,
        }))
    : [];

  return {
    id: raw.id,
    intent: raw.intent,
    startedAt: raw.startedAt,
    ...(typeof raw.endAt === 'number' && Number.isFinite(raw.endAt)
      ? { endAt: raw.endAt }
      : {}),
    consecutiveOffTrackCount: pickFiniteNumber(raw.consecutiveOffTrackCount, 0),
    ...(typeof raw.lastOffTrackNormalizedUrl === 'string' &&
    raw.lastOffTrackNormalizedUrl.length > 0
      ? { lastOffTrackNormalizedUrl: raw.lastOffTrackNormalizedUrl }
      : {}),
    ...(typeof raw.lastShieldCountedUrl === 'string' &&
    raw.lastShieldCountedUrl.length > 0
      ? { lastShieldCountedUrl: raw.lastShieldCountedUrl }
      : {}),
    ...(Object.keys(offTrackReasons).length > 0 ? { offTrackReasons } : {}),
    nudgeCount: pickFiniteNumber(raw.nudgeCount, 0),
    ...(typeof raw.lastOnTrackTabId === 'number' &&
    Number.isInteger(raw.lastOnTrackTabId)
      ? { lastOnTrackTabId: raw.lastOnTrackTabId }
      : {}),
    tabLastOnTrackUrl,
    ...(Object.keys(tabLastOnTrackAt).length > 0 ? { tabLastOnTrackAt } : {}),
    passedUrlCache,
    whitelistUrls: sanitizeStringArray(raw.whitelistUrls, []),
    snoozedTabs,
    ...(Object.keys(snoozedTabMeta).length > 0 ? { snoozedTabMeta } : {}),
    ...(Object.keys(portalRefreshCountByUrl).length > 0
      ? { portalRefreshCountByUrl }
      : {}),
    onTrackRefs,
  };
}

/**
 * 将存储中的原始运行态与默认值安全合并，保证返回结构完整且无共享引用
 */
export function normalizeRuntimeState(raw: unknown): RuntimeState {
  if (!isPlainObject(raw)) {
    return { ...DEFAULT_RUNTIME_STATE };
  }

  const mode: RuntimeMode = VALID_RUNTIME_MODES.has(raw.mode as RuntimeMode)
    ? (raw.mode as RuntimeMode)
    : DEFAULT_RUNTIME_STATE.mode;

  const state: RuntimeState = { mode };

  if (mode === 'idle' && raw.pendingStartupPrompt === true) {
    state.pendingStartupPrompt = true;
  }

  let pendingQueue: SessionState[] = [];
  if (Array.isArray(raw.pendingWrapUpQueue)) {
    const seenIds = new Set<string>();
    for (const item of raw.pendingWrapUpQueue) {
      if (!isPlainObject(item)) {
        continue;
      }
      const cloned = cloneSessionState(item);
      if (!cloned || seenIds.has(cloned.id)) {
        continue;
      }
      seenIds.add(cloned.id);
      pendingQueue.push(cloned);
      if (pendingQueue.length >= MAX_PENDING_WRAP_UP_QUEUE) {
        break;
      }
    }
    if (
      raw.pendingWrapUpQueue.length > 0 &&
      pendingQueue.length === 0 &&
      isPlainObject(raw.pendingWrapUpSession)
    ) {
      const fallbackSingle = cloneSessionState(raw.pendingWrapUpSession);
      if (fallbackSingle) {
        pendingQueue = [fallbackSingle];
      }
    }
  } else if (isPlainObject(raw.pendingWrapUpSession)) {
    const single = cloneSessionState(raw.pendingWrapUpSession);
    if (single) {
      pendingQueue = [single];
    }
  }

  if (pendingQueue.length > 0) {
    const headClone = cloneSessionState(
      pendingQueue[0] as unknown as Record<string, unknown>,
    );
    if (headClone) {
      state.pendingWrapUpSession = headClone;
      state.pendingWrapUpQueue = pendingQueue;
    }
  }

  if (typeof raw.leisureEndAt === 'number' && Number.isFinite(raw.leisureEndAt)) {
    state.leisureEndAt = raw.leisureEndAt;
  }

  if (mode === 'leisure' && raw.leisureLabel === 'until_end_of_day') {
    state.leisureLabel = 'until_end_of_day';
  }

  if (isPlainObject(raw.session)) {
    const session = cloneSessionState(raw.session);
    if (session) {
      state.session = session;
    }
  }

  return state;
}

function normalizeSingleSessionLog(item: unknown): SessionLog | undefined {
  if (
    !isPlainObject(item) ||
    typeof item.id !== 'string' ||
    typeof item.intent !== 'string' ||
    typeof item.startedAt !== 'number' ||
    !Number.isFinite(item.startedAt) ||
    typeof item.endedAt !== 'number' ||
    !Number.isFinite(item.endedAt) ||
    typeof item.durationMin !== 'number' ||
    !Number.isFinite(item.durationMin) ||
    typeof item.takeaway !== 'string' ||
    !Array.isArray(item.refs) ||
    typeof item.nudgeCount !== 'number' ||
    !Number.isFinite(item.nudgeCount)
  ) {
    return undefined;
  }

  return {
    id: item.id,
    intent: item.intent,
    startedAt: item.startedAt,
    endedAt: item.endedAt,
    durationMin: item.durationMin,
    takeaway: item.takeaway,
    refs: item.refs
      .filter(
        (ref): ref is { title: string; url: string } =>
          isPlainObject(ref) &&
          typeof ref.title === 'string' &&
          typeof ref.url === 'string',
      )
      .map((ref) => ({ title: ref.title, url: ref.url })),
    nudgeCount: item.nudgeCount,
  };
}

function normalizeSessionLogs(raw: unknown): SessionLog[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seenIds = new Set<string>();
  const logs: SessionLog[] = [];
  for (const item of raw) {
    const parsed = normalizeSingleSessionLog(item);
    if (!parsed || seenIds.has(parsed.id)) {
      continue;
    }
    seenIds.add(parsed.id);
    logs.push(parsed);
  }
  return logs;
}

// ============================================================================
// 1. UserSettings 读写与局部深度更新
// ============================================================================

async function clearPendingStartupPromptIfModeOff(
  settings: UserSettings,
): Promise<void> {
  if (settings.preferences.startupPromptMode !== 'off') {
    return;
  }
  await withKeyLock(STORAGE_KEYS.RUNTIME_STATE, async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME_STATE);
    const current = normalizeRuntimeState(result[STORAGE_KEYS.RUNTIME_STATE]);
    if (!current.pendingStartupPrompt) {
      return;
    }
    const { pendingStartupPrompt: _drop, ...rest } = current;
    const next = normalizeRuntimeState(rest);
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME_STATE]: next });
  });
}

export async function getUserSettings(): Promise<UserSettings> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.USER_SETTINGS);
  return mergeUserSettings(result[STORAGE_KEYS.USER_SETTINGS], DEFAULT_USER_SETTINGS);
}

export async function setUserSettings(settings: UserSettings): Promise<UserSettings> {
  const saved = await withKeyLock(STORAGE_KEYS.USER_SETTINGS, async () => {
    const normalized = mergeUserSettings(settings, DEFAULT_USER_SETTINGS);
    await chrome.storage.local.set({ [STORAGE_KEYS.USER_SETTINGS]: normalized });
    return mergeUserSettings(normalized, DEFAULT_USER_SETTINGS);
  });
  await clearPendingStartupPromptIfModeOff(saved);
  return saved;
}

export async function updateUserSettings(
  patchOrUpdater:
    | UserSettingsPatch
    | ((current: UserSettings) => UserSettings | UserSettingsPatch),
): Promise<UserSettings> {
  const saved = await withKeyLock(STORAGE_KEYS.USER_SETTINGS, async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.USER_SETTINGS);
    const current = mergeUserSettings(
      result[STORAGE_KEYS.USER_SETTINGS],
      DEFAULT_USER_SETTINGS,
    );
    const patch =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(current) : patchOrUpdater;
    const next = mergeUserSettings(patch, current);
    await chrome.storage.local.set({ [STORAGE_KEYS.USER_SETTINGS]: next });
    return mergeUserSettings(next, DEFAULT_USER_SETTINGS);
  });
  await clearPendingStartupPromptIfModeOff(saved);
  return saved;
}

export async function resetUserSettings(): Promise<UserSettings> {
  return setUserSettings(DEFAULT_USER_SETTINGS);
}

// ============================================================================
// 2. RuntimeState 读写与原子更新
// ============================================================================

export async function getRuntimeState(): Promise<RuntimeState> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME_STATE);
  return normalizeRuntimeState(result[STORAGE_KEYS.RUNTIME_STATE]);
}

export async function setRuntimeState(state: RuntimeState): Promise<RuntimeState> {
  return withKeyLock(STORAGE_KEYS.RUNTIME_STATE, async () => {
    const normalized = normalizeRuntimeState(state);
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME_STATE]: normalized });
    return normalizeRuntimeState(normalized);
  });
}

export async function updateRuntimeState(
  patchOrUpdater:
    | Partial<RuntimeState>
    | ((current: RuntimeState) => RuntimeState),
): Promise<RuntimeState> {
  return withKeyLock(STORAGE_KEYS.RUNTIME_STATE, async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.RUNTIME_STATE);
    const current = normalizeRuntimeState(result[STORAGE_KEYS.RUNTIME_STATE]);
    const candidate =
      typeof patchOrUpdater === 'function'
        ? patchOrUpdater(current)
        : { ...current, ...patchOrUpdater };
    const next = normalizeRuntimeState(candidate);
    await chrome.storage.local.set({ [STORAGE_KEYS.RUNTIME_STATE]: next });
    return normalizeRuntimeState(next);
  });
}

export async function resetRuntimeState(): Promise<RuntimeState> {
  return setRuntimeState(DEFAULT_RUNTIME_STATE);
}

// ============================================================================
// 3. SessionLog 历史记录读写
// ============================================================================

export async function getSessionLogs(): Promise<SessionLog[]> {
  const result = await chrome.storage.local.get(STORAGE_KEYS.SESSION_LOGS);
  return normalizeSessionLogs(result[STORAGE_KEYS.SESSION_LOGS]);
}

export async function setSessionLogs(logs: SessionLog[]): Promise<SessionLog[]> {
  return withKeyLock(STORAGE_KEYS.SESSION_LOGS, async () => {
    const normalized = normalizeSessionLogs(logs).slice(0, MAX_SESSION_LOGS);
    await chrome.storage.local.set({ [STORAGE_KEYS.SESSION_LOGS]: normalized });
    return normalizeSessionLogs(normalized);
  });
}

export interface AppendSessionLogIfAbsentResult {
  logs: SessionLog[];
  log: SessionLog;
  inserted: boolean;
}

export async function appendSessionLog(
  log: SessionLog,
  maxLogs: number = MAX_SESSION_LOGS,
): Promise<SessionLog[]> {
  return withKeyLock(STORAGE_KEYS.SESSION_LOGS, async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SESSION_LOGS);
    const current = normalizeSessionLogs(result[STORAGE_KEYS.SESSION_LOGS]);
    const next = normalizeSessionLogs([log, ...current]).slice(0, Math.max(1, maxLogs));
    await chrome.storage.local.set({ [STORAGE_KEYS.SESSION_LOGS]: next });
    return normalizeSessionLogs(next);
  });
}

export async function appendSessionLogIfAbsent(
  log: SessionLog,
  maxLogs: number = MAX_SESSION_LOGS,
): Promise<AppendSessionLogIfAbsentResult> {
  const candidate = normalizeSingleSessionLog(log);
  if (!candidate) {
    throw new Error('无效的收尾记录格式');
  }

  const cap = Math.max(1, maxLogs);

  return withKeyLock(STORAGE_KEYS.SESSION_LOGS, async () => {
    const result = await chrome.storage.local.get(STORAGE_KEYS.SESSION_LOGS);
    const rawList = result[STORAGE_KEYS.SESSION_LOGS];
    const deduplicated = normalizeSessionLogs(rawList);
    const existing = deduplicated.find((item) => item.id === candidate.id);

    if (existing) {
      const trimmedExisting = deduplicated.slice(0, cap);
      const rawNeedsCleanup =
        Array.isArray(rawList) &&
        (rawList.length !== trimmedExisting.length ||
          deduplicated.length !== rawList.length);
      if (rawNeedsCleanup) {
        await chrome.storage.local.set({
          [STORAGE_KEYS.SESSION_LOGS]: trimmedExisting,
        });
      }
      return {
        logs: normalizeSessionLogs(trimmedExisting),
        log: normalizeSingleSessionLog(existing)!,
        inserted: false,
      };
    }

    const next = [candidate, ...deduplicated].slice(0, cap);
    await chrome.storage.local.set({ [STORAGE_KEYS.SESSION_LOGS]: next });
    return {
      logs: normalizeSessionLogs(next),
      log: normalizeSingleSessionLog(candidate)!,
      inserted: true,
    };
  });
}

// ============================================================================
// 4. chrome.storage.onChanged 类型化监听封装
// ============================================================================

export function onUserSettingsChanged(
  listener: (next: UserSettings, previous: UserSettings) => void,
): () => void {
  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(STORAGE_KEYS.USER_SETTINGS in changes)) {
      return;
    }
    const change = changes[STORAGE_KEYS.USER_SETTINGS];
    if (!change) return;
    listener(
      mergeUserSettings(change.newValue, DEFAULT_USER_SETTINGS),
      mergeUserSettings(change.oldValue, DEFAULT_USER_SETTINGS),
    );
  };

  chrome.storage.onChanged.addListener(handler);
  return () => {
    chrome.storage.onChanged.removeListener(handler);
  };
}

export function onRuntimeStateChanged(
  listener: (next: RuntimeState, previous: RuntimeState) => void,
): () => void {
  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(STORAGE_KEYS.RUNTIME_STATE in changes)) {
      return;
    }
    const change = changes[STORAGE_KEYS.RUNTIME_STATE];
    if (!change) return;
    listener(
      normalizeRuntimeState(change.newValue),
      normalizeRuntimeState(change.oldValue),
    );
  };

  chrome.storage.onChanged.addListener(handler);
  return () => {
    chrome.storage.onChanged.removeListener(handler);
  };
}

export function onSessionLogsChanged(
  listener: (next: SessionLog[], previous: SessionLog[]) => void,
): () => void {
  const handler = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local' || !(STORAGE_KEYS.SESSION_LOGS in changes)) {
      return;
    }
    const change = changes[STORAGE_KEYS.SESSION_LOGS];
    if (!change) return;
    listener(
      normalizeSessionLogs(change.newValue),
      normalizeSessionLogs(change.oldValue),
    );
  };

  chrome.storage.onChanged.addListener(handler);
  return () => {
    chrome.storage.onChanged.removeListener(handler);
  };
}
