import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALARM_NAMES,
  cancelFocus,
  checkIdleHighRisk,
  clearDeliveredWrapUpTab,
  completeFocus,
  computeEndOfLocalDayMs,
  dismissStartupPrompt,
  dispatchExpiredFocusWrapUp,
  endLeisure,
  enqueuePendingWrapUp,
  evaluatePageCheck,
  getStateSnapshot,
  HAD_ZERO_NORMAL_WINDOWS_SESSION_KEY,
  handleBrowserStartup,
  handleSessionAlarm,
  handleWindowCreated,
  handleWindowRemoved,
  MAX_STARTUP_PAGE_RETRY_ATTEMPTS,
  reconcileExpiredState,
  removePendingWrapUpById,
  retryPendingStartupPageIfNeeded,
  STARTUP_PAGE_RETRY_COALESCE_MS,
  STARTUP_PAGE_RETRY_SESSION_KEY,
  startFocus,
  startLeisure,
  switchIntent,
  testApiConnection,
  whitelistCurrentPage,
} from '../src/core/session-engine';
import {
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  setRuntimeState,
  setSessionLogs,
  updateRuntimeState,
  updateUserSettings,
} from '../src/core/storage';
import { isToggleFocusShortcut, parseBoundedMinutes } from '../src/utils/time';

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

function installMockChromeEnv() {
  let store: Record<string, unknown> = {};
  const storageListeners = new Set<StorageChangeListener>();
  const alarms = new Map<string, chrome.alarms.Alarm>();

  const emitStorageChanges = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName = 'local',
  ) => {
    for (const listener of storageListeners) {
      listener(changes, areaName);
    }
  };

  const local = {
    get: vi.fn(
      async (keys?: string | string[] | Record<string, unknown> | null) => {
        if (keys === undefined || keys === null) {
          return structuredClone(store);
        }
        if (typeof keys === 'string') {
          return keys in store ? { [keys]: structuredClone(store[keys]) } : {};
        }
        if (Array.isArray(keys)) {
          const picked: Record<string, unknown> = {};
          for (const key of keys) {
            if (key in store) {
              picked[key] = structuredClone(store[key]);
            }
          }
          return picked;
        }
        const picked: Record<string, unknown> = {};
        for (const [key, fallback] of Object.entries(keys)) {
          picked[key] = key in store ? structuredClone(store[key]) : fallback;
        }
        return picked;
      },
    ),
    set: vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [key, value] of Object.entries(items)) {
        const cloned = structuredClone(value);
        changes[key] = {
          oldValue: key in store ? structuredClone(store[key]) : undefined,
          newValue: structuredClone(cloned),
        };
        store[key] = cloned;
      }
      emitStorageChanges(changes, 'local');
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const key of list) {
        if (key in store) {
          changes[key] = {
            oldValue: structuredClone(store[key]),
            newValue: undefined,
          };
          delete store[key];
        }
      }
      if (Object.keys(changes).length > 0) {
        emitStorageChanges(changes, 'local');
      }
    }),
    clear: vi.fn(async () => {
      store = {};
    }),
  };

  const onChanged = {
    addListener: vi.fn((fn: StorageChangeListener) => {
      storageListeners.add(fn);
    }),
    removeListener: vi.fn((fn: StorageChangeListener) => {
      storageListeners.delete(fn);
    }),
    hasListener: vi.fn((fn: StorageChangeListener) =>
      storageListeners.has(fn),
    ),
  };

  const alarmsApi = {
    create: vi.fn(
      async (name: string, alarmInfo: chrome.alarms.AlarmCreateInfo) => {
        alarms.set(name, {
          name,
          scheduledTime:
            alarmInfo.when ??
            Date.now() + (alarmInfo.delayInMinutes ?? 0) * 60_000,
          persistAcrossSessions: true,
          ...(alarmInfo.periodInMinutes !== undefined
            ? { periodInMinutes: alarmInfo.periodInMinutes }
            : {}),
        });
      },
    ),
    clear: vi.fn(async (name: string) => {
      return alarms.delete(name);
    }),
    clearAll: vi.fn(async () => {
      alarms.clear();
      return true;
    }),
    get: vi.fn(async (name: string) => alarms.get(name)),
    getAll: vi.fn(async () => Array.from(alarms.values())),
  };

  let badgeText = '';
  let badgeBgColor = '';

  const actionApi = {
    setBadgeText: vi.fn(async ({ text }: { text: string }) => {
      badgeText = text;
    }),
    setBadgeBackgroundColor: vi.fn(async ({ color }: { color: string }) => {
      badgeBgColor = color;
    }),
    setBadgeTextColor: vi.fn(async () => undefined),
  };

  let activeTabs: chrome.tabs.Tab[] = [];
  let currentWindowId = 1;

  const tabsApi = {
    get: vi.fn(async (tabId: number) => {
      const found = activeTabs.find((t) => t.id === tabId);
      if (!found) {
        throw new Error(`No tab with id: ${tabId}`);
      }
      return { ...found };
    }),
    query: vi.fn(
      async (queryInfo?: {
        active?: boolean;
        currentWindow?: boolean;
        lastFocusedWindow?: boolean;
        windowId?: number;
      }) => {
        let filtered = [...activeTabs];
        if (typeof queryInfo?.windowId === 'number') {
          filtered = filtered.filter((t) => t.windowId === queryInfo.windowId);
        } else if (
          queryInfo?.currentWindow ||
          queryInfo?.lastFocusedWindow
        ) {
          filtered = filtered.filter((t) => t.windowId === currentWindowId);
        }
        if (typeof queryInfo?.active === 'boolean') {
          filtered = filtered.filter((t) => t.active === queryInfo.active);
        }
        return filtered;
      },
    ),
    sendMessage: vi.fn(async () => undefined),
    create: vi.fn(async ({ url, active }: { url?: string; active?: boolean }) => {
      const created = {
        id: 500 + activeTabs.length,
        url: url ?? '',
        active: active ?? true,
        index: activeTabs.length,
        pinned: false,
        highlighted: Boolean(active ?? true),
        windowId: currentWindowId,
        incognito: false,
        selected: Boolean(active ?? true),
        discarded: false,
        autoDiscardable: true,
        frozen: false,
        lastAccessed: Date.now(),
        groupId: -1,
      } as chrome.tabs.Tab;
      activeTabs = [...activeTabs, created];
      return created;
    }),
    update: vi.fn(
      async (tabId: number, updateInfo: { active?: boolean; url?: string }) => {
        activeTabs = activeTabs.map((tab) =>
          tab.id === tabId ? { ...tab, ...updateInfo } : tab,
        );
        return activeTabs.find((tab) => tab.id === tabId);
      },
    ),
  };

  type MockWindowType = NonNullable<chrome.windows.Window['type']>;
  let openWindows: Array<{ id: number; type: MockWindowType }> = [
    { id: 1, type: 'normal' },
  ];

  const windowsApi = {
    get: vi.fn(async (windowId: number) => {
      const found = openWindows.find((w) => w.id === windowId);
      if (!found) {
        throw new Error(`No window with id: ${windowId}`);
      }
      return { ...found };
    }),
    getAll: vi.fn(
      async (getInfo?: { windowTypes?: MockWindowType[] }) => {
        if (getInfo?.windowTypes && getInfo.windowTypes.length > 0) {
          const allowed = new Set(getInfo.windowTypes);
          return openWindows.filter((w) => allowed.has(w.type));
        }
        return [...openWindows];
      },
    ),
    update: vi.fn(
      async (windowId: number, updateInfo: { focused?: boolean }) => {
        if (updateInfo.focused) {
          currentWindowId = windowId;
        }
        return { id: windowId, focused: Boolean(updateInfo.focused) };
      },
    ),
  };

  const runtimeApi = {
    getURL: vi.fn(
      (path: string) =>
        `chrome-extension://test-ext-id/${path.replace(/^\/+/, '')}`,
    ),
  };

  vi.stubGlobal('chrome', {
    storage: { local, onChanged },
    alarms: alarmsApi,
    action: actionApi,
    tabs: tabsApi,
    windows: windowsApi,
    runtime: runtimeApi,
  });

  return {
    alarms,
    alarmsApi,
    actionApi,
    tabsApi,
    windowsApi,
    setActiveTabs: (tabs: chrome.tabs.Tab[]) => {
      activeTabs = tabs;
    },
    setOpenWindows: (
      wins: Array<{ id: number; type: MockWindowType }>,
    ) => {
      openWindows = wins;
    },
    setCurrentWindowId: (windowId: number) => {
      currentWindowId = windowId;
    },
    getCurrentWindowId: () => currentWindowId,
    getBadgeState: () => ({ text: badgeText, bgColor: badgeBgColor }),
  };
}

describe('Phase 1 session-engine & BYOK connection probe', () => {
  let env: ReturnType<typeof installMockChromeEnv>;

  beforeEach(() => {
    env = installMockChromeEnv();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('startFocus & recentIntents deduplication (max 5)', () => {
    it('creates focusing SessionState, deduplicates recentIntents up to 5 items, and manages alarms/badge', async () => {
      const baseNow = 1_700_000_000_000;

      // Untimed focus
      const first = await startFocus('  查电路仿真报错  ', undefined, baseNow);
      expect(first.mode).toBe('focusing');
      expect(first.session?.intent).toBe('查电路仿真报错');
      expect(first.session?.startedAt).toBe(baseNow);
      expect(first.session?.endAt).toBeUndefined();
      expect(env.alarms.has(ALARM_NAMES.FOCUS_END)).toBe(false);
      expect(env.getBadgeState().text).toBe('ON');

      // Add 5 more intents including a duplicate to verify dedup + cap at 5
      await startFocus('意图 B', undefined, baseNow + 1_000);
      await startFocus('意图 C', undefined, baseNow + 2_000);
      await startFocus('意图 D', undefined, baseNow + 3_000);
      await startFocus('意图 E', undefined, baseNow + 4_000);
      // Re-use '意图 B' -> moves to front instead of duplicating
      await startFocus('意图 B', undefined, baseNow + 5_000);

      let settings = await getUserSettings();
      expect(settings.recentIntents).toEqual([
        '意图 B',
        '意图 E',
        '意图 D',
        '意图 C',
        '查电路仿真报错',
      ]);

      // Push 6th unique intent -> oldest ('查电路仿真报错') drops off
      const timedState = await startFocus('看 Vite 源码', 30, baseNow + 6_000);
      settings = await getUserSettings();
      expect(settings.recentIntents).toEqual([
        '看 Vite 源码',
        '意图 B',
        '意图 E',
        '意图 D',
        '意图 C',
      ]);
      expect(settings.recentIntents).toHaveLength(5);

      expect(timedState.session?.endAt).toBe(baseNow + 6_000 + 30 * 60_000);
      expect(env.alarms.get(ALARM_NAMES.FOCUS_END)?.scheduledTime).toBe(
        baseNow + 6_000 + 30 * 60_000,
      );
      expect(env.alarms.has(ALARM_NAMES.BADGE_TICK)).toBe(true);
      expect(env.getBadgeState().text).toBe('30m');
    });

    it('rejects empty intent strings', async () => {
      await expect(startFocus('   ')).rejects.toThrow('请输入本次专注意图');
    });
  });

  describe('switchIntent, completeFocus, and cancelFocus', () => {
    it('updates intent, updates recentIntents, and clears passedUrlCache on switchIntent', async () => {
      const t0 = 1_700_000_000_000;
      const started = await startFocus('学 TypeScript 类型体操', 25, t0);
      const originalSessionId = started.session!.id;

      // Seed passedUrlCache & consecutiveOffTrackCount
      await updateRuntimeState((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              consecutiveOffTrackCount: 1,
              passedUrlCache: {
                'https://www.typescriptlang.org/docs': {
                  status: 'on_track',
                  reason: 'TS 官方文档',
                  judgedAt: t0 + 5_000,
                },
              },
              whitelistUrls: ['https://github.com/type-challenges/type-challenges'],
            }
          : undefined,
      }));

      const switched = await switchIntent('排查 WXT Shadow DOM 样式', t0 + 60_000);

      expect(switched.mode).toBe('focusing');
      expect(switched.session?.id).toBe(originalSessionId);
      expect(switched.session?.intent).toBe('排查 WXT Shadow DOM 样式');
      expect(switched.session?.passedUrlCache).toEqual({});
      expect(switched.session?.consecutiveOffTrackCount).toBe(0);
      // Preserves whitelistUrls and session timing
      expect(switched.session?.whitelistUrls).toEqual([
        'https://github.com/type-challenges/type-challenges',
      ]);

      const settings = await getUserSettings();
      expect(settings.recentIntents.slice(0, 2)).toEqual([
        '排查 WXT Shadow DOM 样式',
        '学 TypeScript 类型体操',
      ]);
    });

    it('completes focus (optionally recording SessionLog) and cancels focus cleanly', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('查 LTspice 收敛问题', 15, t0);

      const { runtimeState: afterComplete, log } = await completeFocus(
        {
          takeaway: '补 GND 参考点即可收敛',
          refs: [{ title: 'LTspice 教程', url: 'https://example.com/ltspice' }],
        },
        t0 + 12 * 60_000,
      );

      expect(afterComplete).toEqual({ mode: 'idle' });
      expect(log?.intent).toBe('查 LTspice 收敛问题');
      expect(log?.durationMin).toBe(12);
      expect(log?.takeaway).toBe('补 GND 参考点即可收敛');
      expect(env.alarms.size).toBe(0);
      expect(env.getBadgeState().text).toBe('');

      const logs = await getSessionLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0]?.takeaway).toBe('补 GND 参考点即可收敛');

      // Phase 1 direct skipWrapUp completion does not append an empty log
      await startFocus('临时查文档', undefined, t0 + 20 * 60_000);
      const skipped = await completeFocus(
        { skipWrapUp: true },
        t0 + 25 * 60_000,
      );
      expect(skipped.runtimeState).toEqual({ mode: 'idle' });
      expect(skipped.log).toBeUndefined();
      expect(await getSessionLogs()).toHaveLength(1);

      // cancelFocus clears alarms and returns to idle
      await startFocus('测试取消', 15, t0 + 30 * 60_000);
      expect(env.alarms.has(ALARM_NAMES.FOCUS_END)).toBe(true);
      const cancelled = await cancelFocus(t0 + 31 * 60_000);
      expect(cancelled).toEqual({ mode: 'idle' });
      expect(env.alarms.size).toBe(0);
    });
  });

  describe('startLeisure, endLeisure & MV3 sleep expiration reconciliation', () => {
    it('enters leisure mode, creates alarm, and auto-returns to idle upon expiration or alarm fire', async () => {
      const t0 = 1_700_000_000_000;
      const leisureState = await startLeisure(15, t0);

      expect(leisureState).toEqual({
        mode: 'leisure',
        leisureEndAt: t0 + 15 * 60_000,
      });
      expect(env.alarms.get(ALARM_NAMES.LEISURE_END)?.scheduledTime).toBe(
        t0 + 15 * 60_000,
      );
      expect(env.getBadgeState().text).toBe('休');

      // Before expiry: stays in leisure
      const midCheck = await reconcileExpiredState(t0 + 10 * 60_000);
      expect(midCheck.expired).toBe(false);
      expect(midCheck.runtimeState.mode).toBe('leisure');

      // Simulate MV3 Service Worker waking up after leisureEndAt passed
      const expiredCheck = await handleSessionAlarm(
        ALARM_NAMES.LEISURE_END,
        t0 + 15 * 60_000 + 500,
      );
      expect(expiredCheck.expired).toBe(true);
      expect(expiredCheck.runtimeState).toEqual({ mode: 'idle' });
      expect((await getRuntimeState()).mode).toBe('idle');
      expect(env.alarms.size).toBe(0);
      expect(env.getBadgeState().text).toBe('');
    });

    it('reconciles expired timed focus session when GET_STATE (getStateSnapshot) is called after SW sleep and retains pendingWrapUpSession', async () => {
      const t0 = 1_700_000_000_000;
      const started = await startFocus('限时 15 分钟阅读论文', 15, t0);

      const { snapshot, expired } = await getStateSnapshot(t0 + 16 * 60_000);
      expect(expired).toBe(true);
      expect(snapshot.runtimeState.mode).toBe('idle');
      expect(snapshot.runtimeState.pendingWrapUpSession?.id).toBe(
        started.session?.id,
      );
      expect(snapshot.runtimeState.pendingWrapUpSession?.intent).toBe(
        '限时 15 分钟阅读论文',
      );
      expect(env.alarms.size).toBe(0);
    });

    it('supports ending leisure early via endLeisure', async () => {
      const t0 = 1_700_000_000_000;
      await startLeisure(30, t0);
      const ended = await endLeisure(t0 + 5 * 60_000);
      expect(ended).toEqual({ mode: 'idle' });
      expect(env.alarms.size).toBe(0);
    });

    it('supports custom duration object and untilEndOfDay (exact local next-day 00:00:00) with auto-expiry reconciliation', async () => {
      // Afternoon local timestamp: 2026-12-26 14:35:20.450 (local timezone)
      const afternoonLocal = new Date(2026, 11, 26, 14, 35, 20, 450).getTime();
      const expectedMidnight = new Date(2026, 11, 27, 0, 0, 0, 0).getTime();

      expect(computeEndOfLocalDayMs(afternoonLocal)).toBe(expectedMidnight);

      const eodState = await startLeisure(
        { untilEndOfDay: true },
        afternoonLocal,
      );
      expect(eodState).toEqual({
        mode: 'leisure',
        leisureEndAt: expectedMidnight,
        leisureLabel: 'until_end_of_day',
      });
      // Persisted cleanly in chrome.storage.local including leisureLabel
      expect(await getRuntimeState()).toEqual({
        mode: 'leisure',
        leisureEndAt: expectedMidnight,
        leisureLabel: 'until_end_of_day',
      });
      expect(env.alarms.get(ALARM_NAMES.LEISURE_END)?.scheduledTime).toBe(
        expectedMidnight,
      );
      expect(env.getBadgeState().text).toBe('休');

      // 1 second before midnight -> still in leisure
      const beforeMidnight = await reconcileExpiredState(
        expectedMidnight - 1_000,
      );
      expect(beforeMidnight.expired).toBe(false);
      expect(beforeMidnight.runtimeState.leisureLabel).toBe(
        'until_end_of_day',
      );

      // At midnight -> alarm / reconciliation resets back to idle and clears leisureLabel
      const atMidnight = await handleSessionAlarm(
        ALARM_NAMES.LEISURE_END,
        expectedMidnight,
      );
      expect(atMidnight.expired).toBe(true);
      expect(atMidnight.runtimeState).toEqual({ mode: 'idle' });
      expect(await getRuntimeState()).toEqual({ mode: 'idle' });

      // Custom object durationMin (e.g. 95 minutes)
      const customLeisure = await startLeisure(
        { durationMin: 95 },
        afternoonLocal,
      );
      expect(customLeisure).toEqual({
        mode: 'leisure',
        leisureEndAt: afternoonLocal + 95 * 60_000,
      });
      expect(customLeisure.leisureLabel).toBeUndefined();

      // Rejects invalid custom durations
      await expect(startLeisure({ durationMin: 0 })).rejects.toThrow(
        '休闲时长必须为大于 0 的分钟数',
      );
      await expect(startLeisure({ durationMin: -10 })).rejects.toThrow(
        '休闲时长必须为大于 0 的分钟数',
      );
      await expect(startLeisure({})).rejects.toThrow(
        '休闲时长必须为大于 0 的分钟数',
      );
    });

    it('validates bounded custom focus/leisure minutes and macOS Option+Shift+L shortcut physical keyCode', () => {
      // Focus custom bounds: 1..480
      expect(parseBoundedMinutes('1', 1, 480)).toBe(1);
      expect(parseBoundedMinutes(' 25 ', 1, 480)).toBe(25);
      expect(parseBoundedMinutes('480', 1, 480)).toBe(480);
      expect(parseBoundedMinutes('0', 1, 480)).toBeNull();
      expect(parseBoundedMinutes('481', 1, 480)).toBeNull();
      expect(parseBoundedMinutes('25.5', 1, 480)).toBeNull();
      expect(parseBoundedMinutes('', 1, 480)).toBeNull();

      // Leisure custom bounds: 1..720
      expect(parseBoundedMinutes('720', 1, 720)).toBe(720);
      expect(parseBoundedMinutes('721', 1, 720)).toBeNull();

      // macOS Option+Shift+L inside <input> produces key: 'Ò' with physical code: 'KeyL'
      expect(
        isToggleFocusShortcut({
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
          code: 'KeyL',
        }),
      ).toBe(true);
      expect(
        isToggleFocusShortcut({
          metaKey: true,
          ctrlKey: false,
          altKey: true,
          shiftKey: true,
          code: 'KeyL',
        }),
      ).toBe(false);
      expect(
        isToggleFocusShortcut({
          metaKey: false,
          ctrlKey: false,
          altKey: true,
          shiftKey: false,
          code: 'KeyL',
        }),
      ).toBe(false);
    });
  });

  describe('CHECK_IDLE_HIGH_RISK subdomain & mode matching', () => {
    it('matches exact high-risk domains and subdomains in idle mode while rejecting lookalike suffixes', async () => {
      const exactMatch = await checkIdleHighRisk('https://bilibili.com/');
      expect(exactMatch.shouldPromptIntent).toBe(true);
      expect(exactMatch.matchedDomain).toBe('bilibili.com');

      const subMatch = await checkIdleHighRisk(
        'https://www.bilibili.com/video/BV1xx411c7mD',
      );
      expect(subMatch.shouldPromptIntent).toBe(true);
      expect(subMatch.matchedDomain).toBe('bilibili.com');

      const deepSubMatch = await checkIdleHighRisk(
        'https://search.bilibili.com/all?keyword=ltspice',
      );
      expect(deepSubMatch.shouldPromptIntent).toBe(true);
      expect(deepSubMatch.matchedDomain).toBe('bilibili.com');

      // Boundary safety: netflix.com / dropbox.com end with 'x.com' characters, must NOT match x.com!
      const netflixCheck = await checkIdleHighRisk('https://www.netflix.com/browse');
      expect(netflixCheck.shouldPromptIntent).toBe(false);

      const fakeBiliCheck = await checkIdleHighRisk('https://notbilibili.com/');
      expect(fakeBiliCheck.shouldPromptIntent).toBe(false);

      // Custom high-risk domain added by user
      await updateUserSettings((prev) => ({
        highRiskDomains: [
          ...prev.highRiskDomains,
          { domain: 'reddit.com', feedPaths: ['/'] },
        ],
      }));
      const redditCheck = await checkIdleHighRisk(
        'https://old.reddit.com/r/typescript',
      );
      expect(redditCheck.shouldPromptIntent).toBe(true);
      expect(redditCheck.matchedDomain).toBe('reddit.com');
    });

    it('does not prompt during active focusing or leisure mode, unless leisure already expired', async () => {
      const t0 = 1_700_000_000_000;

      await startFocus('查教程', undefined, t0);
      const duringFocus = await checkIdleHighRisk(
        'https://www.bilibili.com/',
        t0 + 1_000,
      );
      expect(duringFocus.shouldPromptIntent).toBe(false);

      await startLeisure(15, t0);
      const duringLeisure = await checkIdleHighRisk(
        'https://www.bilibili.com/',
        t0 + 5 * 60_000,
      );
      expect(duringLeisure.shouldPromptIntent).toBe(false);

      // After 15m leisure expires, visiting bilibili reconciles back to idle and prompts
      const afterLeisureExpired = await checkIdleHighRisk(
        'https://www.bilibili.com/',
        t0 + 16 * 60_000,
      );
      expect(afterLeisureExpired.expired).toBe(true);
      expect(afterLeisureExpired.shouldPromptIntent).toBe(true);
      expect(afterLeisureExpired.matchedDomain).toBe('bilibili.com');
    });
  });

  describe('TEST_API_CONNECTION probe handling', () => {
    it('returns connected: true with latencyMs and model on valid Chat Completions response', async () => {
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe('https://api.deepseek.com/v1/chat/completions');
        expect(init?.method).toBe('POST');
        expect((init?.headers as Record<string, string>).Authorization).toBe(
          'Bearer sk-test-valid',
        );

        return new Response(
          JSON.stringify({
            id: 'chatcmpl-123',
            model: 'deepseek-chat',
            choices: [{ index: 0, message: { role: 'assistant', content: 'pong' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      });
      vi.stubGlobal('fetch', fetchMock);

      const result = await testApiConnection({
        mode: 'byok',
        baseUrl: 'https://api.deepseek.com/v1/',
        apiKey: 'sk-test-valid',
        model: 'deepseek-chat',
      });

      expect(result.connected).toBe(true);
      if (result.connected) {
        expect(result.model).toBe('deepseek-chat');
        expect(result.latencyMs).toBeGreaterThan(0);
      }
    });

    it('reports explicit 401 and 404 HTTP errors', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({ error: { message: 'Incorrect API key provided' } }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const res401 = await testApiConnection({
        mode: 'byok',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-wrong-key',
        model: 'gpt-4o-mini',
      });

      expect(res401.connected).toBe(false);
      if (!res401.connected) {
        expect(res401.statusCode).toBe(401);
        expect(res401.error).toContain('401 Key 无效');
      }

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({ error: { message: 'Model not found' } }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const res404 = await testApiConnection({
        mode: 'byok',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-valid',
        model: 'non-existent-model',
      });

      expect(res404.connected).toBe(false);
      if (!res404.connected) {
        expect(res404.statusCode).toBe(404);
        expect(res404.error).toContain('404 模型不存在');
      }
    });

    it('aborts after 5 seconds and reports a clear timeout error', async () => {
      vi.useFakeTimers();

      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                const abortErr = new Error('The operation was aborted.');
                abortErr.name = 'AbortError';
                reject(abortErr);
              });
            }),
        ),
      );

      const pending = testApiConnection({
        mode: 'byok',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-timeout-test',
        model: 'gpt-4o-mini',
      });

      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(result.connected).toBe(false);
      if (!result.connected) {
        expect(result.error).toContain('超时');
        expect(result.error).toContain('5 秒');
      }
    });
  });

  describe('Phase 2 evaluatePageCheck 3-layer detection funnel', () => {
    function stubLlmVerdict(status: 'on_track' | 'off_track' | 'uncertain', reason: string) {
      const fetchMock = vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ status, reason }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    it('short-circuits in non-focusing modes and on Layer 1 privacy URLs with zero LLM calls', async () => {
      const fetchMock = stubLlmVerdict('off_track', '不应被调用');
      await updateUserSettings({
        api: { apiKey: 'sk-test' },
        customPrivacyRules: ['internal.corp.com'],
      });

      // Idle mode -> no intervention, no fetch
      const idleRes = await evaluatePageCheck(1, {
        url: 'https://www.bilibili.com/video/BV1fun',
        title: '搞笑视频',
        pageType: 'content',
        snippet: '搞笑段子合集',
      });
      expect(idleRes.intervention).toBe('none');
      expect(fetchMock).not.toHaveBeenCalled();

      // Focusing mode + Layer 1 privacy URLs -> layer: 'privacy', zero fetch
      await startFocus('查 React 文档', undefined, 1_700_000_000_000);

      for (const privacyUrl of [
        'http://localhost:5173/app',
        'https://mail.google.com/mail/u/0/',
        'https://github.com/login',
        'https://wiki.internal.corp.com/architecture',
      ]) {
        const res = await evaluatePageCheck(1, {
          url: privacyUrl,
          title: 'Private',
          pageType: 'content',
          snippet: '',
        });
        expect(res).toEqual({
          layer: 'privacy',
          intervention: 'none',
        });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('hits Layer 2 snooze, whitelist, and normalized passedUrlCache while deduplicating onTrackRefs', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ api: { apiKey: 'sk-test' } });
      await startFocus('查电路仿真报错', undefined, t0);

      // Seed snoozedTab (tab 7) and whitelistUrl
      await updateRuntimeState((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              snoozedTabs: { 7: t0 + 120_000 },
              whitelistUrls: ['https://www.bilibili.com/video/BV1whitelisted'],
            }
          : undefined,
      }));

      const fetchMock = stubLlmVerdict('on_track', 'LTspice 接地收敛教程');

      // 1. Snooze hit on tab 7 before expiry
      const snoozeRes = await evaluatePageCheck(
        7,
        {
          url: 'https://weibo.com/12345/post',
          title: '微博帖子',
          pageType: 'content',
          snippet: '随便看看',
        },
        t0 + 30_000,
      );
      expect(snoozeRes.layer).toBe('snooze');
      expect(snoozeRes.intervention).toBe('none');
      expect(fetchMock).not.toHaveBeenCalled();

      // 2. Whitelist hit (even when URL carries tracking query parameters)
      const whitelistRes = await evaluatePageCheck(
        2,
        {
          url: 'https://www.bilibili.com/video/BV1whitelisted/?spm_id_from=333.999&vd_source=xyz',
          title: '手动白名单视频',
          pageType: 'content',
          snippet: '跨学科参考内容',
        },
        t0 + 31_000,
      );
      expect(whitelistRes.layer).toBe('whitelist');
      expect(whitelistRes.intervention).toBe('none');
      expect(fetchMock).not.toHaveBeenCalled();

      // 3. First visit to tutorial video -> Layer 3 LLM -> cached + recorded in onTrackRefs & tab history
      const firstTutorial = await evaluatePageCheck(
        5,
        {
          url: 'https://www.bilibili.com/video/BV1ltspice/?spm_id_from=333.1007',
          title: 'LTspice 收敛调试教程',
          pageType: 'content',
          snippet: '讲解 Timestep too small 解决方案',
        },
        t0 + 40_000,
      );
      expect(firstTutorial.layer).toBe('llm');
      expect(firstTutorial.verdict?.status).toBe('on_track');
      expect(firstTutorial.pill?.indicator).toBe('on_track');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 4. Second visit with different tracking params & anchor -> hits Layer 2 cache, zero extra LLM call
      const secondTutorial = await evaluatePageCheck(
        5,
        {
          url: 'https://www.bilibili.com/video/BV1ltspice?utm_source=share#reply1',
          title: 'LTspice 收敛调试教程',
          pageType: 'content',
          snippet: '讲解 Timestep too small 解决方案',
        },
        t0 + 50_000,
      );
      expect(secondTutorial.layer).toBe('cache');
      expect(secondTutorial.verdict?.reason).toBe('LTspice 接地收敛教程');
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const state = await getRuntimeState();
      expect(state.session?.lastOnTrackTabId).toBe(5);
      expect(state.session?.tabLastOnTrackUrl[5]).toBe(
        'https://www.bilibili.com/video/BV1ltspice?utm_source=share#reply1',
      );
      expect(state.session?.onTrackRefs).toEqual([
        {
          title: 'LTspice 收敛调试教程',
          url: 'https://www.bilibili.com/video/BV1ltspice',
          visitedAt: t0 + 40_000,
        },
      ]);
    });

    it('never caches infinite-scroll feed pages in passedUrlCache so 60s viewport rechecks catch scrolled off_track content', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ api: { apiKey: 'sk-test' } });
      await startFocus('关注 Vite 8 发布技术讨论', undefined, t0);

      // Initial post-grace check on x.com/home sees technical posts -> on_track
      const fetchFirst = stubLlmVerdict('on_track', '首屏为 Vite 8 技术讨论');
      const firstFeedCheck = await evaluatePageCheck(
        3,
        {
          url: 'https://x.com/home',
          title: 'Home / X',
          pageType: 'feed',
          snippet: 'Evan You: Vite 8 beta benchmarks and Rolldown integration',
        },
        t0 + 45_000,
      );
      expect(firstFeedCheck.layer).toBe('llm');
      expect(firstFeedCheck.verdict?.status).toBe('on_track');
      expect(fetchFirst).toHaveBeenCalledTimes(1);

      // Feed URL MUST NOT be stored in passedUrlCache
      const afterFirstState = await getRuntimeState();
      expect(afterFirstState.session?.passedUrlCache).toEqual({});

      // 60s later user scrolled into unrelated celebrity gossip -> recheck calls LLM instead of hitting cache
      const fetchSecond = stubLlmVerdict('off_track', '视口内均为娱乐八卦帖子');
      const recheckRes = await evaluatePageCheck(
        3,
        {
          url: 'https://x.com/home',
          title: 'Home / X',
          pageType: 'feed',
          snippet: '娱乐八卦热搜大盘点 搞笑段子合集',
          isFeedRecheck: true,
        },
        t0 + 105_000,
      );
      expect(recheckRes.layer).toBe('llm');
      expect(recheckRes.verdict?.status).toBe('off_track');
      expect(recheckRes.pill?.indicator).toBe('off_track');
      expect(recheckRes.intervention).toBe('soft_nudge');
      expect(fetchSecond).toHaveBeenCalledTimes(1);
    });

    it('does not cache degraded Fail-Open verdicts, allowing automatic recovery after API Key is configured', async () => {
      const t0 = 1_700_000_000_000;
      // Start with empty API key -> degraded uncertain
      await updateUserSettings({ api: { apiKey: '' } });
      await startFocus('阅读 TypeScript 手册', undefined, t0);

      const degradedRes = await evaluatePageCheck(
        1,
        {
          url: 'https://www.typescriptlang.org/docs/handbook/2/generics.html',
          title: 'TypeScript: Documentation - Generics',
          pageType: 'content',
          snippet: 'Generics allow creating reusable type-safe components.',
        },
        t0 + 5_000,
      );

      expect(degradedRes.layer).toBe('llm');
      expect(degradedRes.verdict?.status).toBe('uncertain');
      expect(degradedRes.verdict?.degraded).toBe(true);
      expect(degradedRes.pill?.indicator).toBe('degraded');
      expect(degradedRes.intervention).toBe('none');
      expect((await getRuntimeState()).session?.passedUrlCache).toEqual({});

      // User configures API Key -> re-checking the exact same URL invokes LLM and caches non-degraded verdict
      await updateUserSettings({ api: { apiKey: 'sk-fixed-key' } });
      const fetchMock = stubLlmVerdict('uncertain', '内容中性偏技术，默认放行');

      const recoveredRes = await evaluatePageCheck(
        1,
        {
          url: 'https://www.typescriptlang.org/docs/handbook/2/generics.html',
          title: 'TypeScript: Documentation - Generics',
          pageType: 'content',
          snippet: 'Generics allow creating reusable type-safe components.',
        },
        t0 + 15_000,
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(recoveredRes.layer).toBe('llm');
      expect(recoveredRes.verdict?.degraded).toBeUndefined();
      expect(recoveredRes.pill?.indicator).toBe('on_track');

      // Non-degraded uncertain IS cached on subsequent check
      const cachedUncertain = await evaluatePageCheck(
        1,
        {
          url: 'https://www.typescriptlang.org/docs/handbook/2/generics.html',
          title: 'TypeScript: Documentation - Generics',
          pageType: 'content',
          snippet: 'Generics allow creating reusable type-safe components.',
        },
        t0 + 20_000,
      );
      expect(cachedUncertain.layer).toBe('cache');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('tracks consecutiveOffTrackCount across distinct off_track URLs without double-counting the same normalized URL, and resets on on_track', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ api: { apiKey: 'sk-test' } });
      await startFocus('写后端接口', undefined, t0);

      stubLlmVerdict('off_track', '网购逛街与后端开发无关');

      // 1st off_track page -> count = 1 -> soft_nudge
      const firstOff = await evaluatePageCheck(
        10,
        {
          url: 'https://item.taobao.com/item.htm?id=1001&spm=a21bo',
          title: '新款休闲运动鞋',
          pageType: 'content',
          snippet: '限时折扣包邮',
        },
        t0 + 10_000,
      );
      expect(firstOff.intervention).toBe('soft_nudge');
      expect(firstOff.softNudgeSec).toBe(30);
      expect((await getRuntimeState()).session?.consecutiveOffTrackCount).toBe(1);

      // Re-checking the SAME normalized URL (with different tracking query) must NOT increment count to 2
      const duplicateOff = await evaluatePageCheck(
        10,
        {
          url: 'https://item.taobao.com/item.htm?id=1001&utm_source=copy',
          title: '新款休闲运动鞋',
          pageType: 'content',
          snippet: '限时折扣包邮',
        },
        t0 + 12_000,
      );
      expect(duplicateOff.intervention).toBe('soft_nudge');
      expect((await getRuntimeState()).session?.consecutiveOffTrackCount).toBe(1);

      // 2nd DIFFERENT off_track page -> count = 2 -> fullscreen_shield
      const secondOff = await evaluatePageCheck(
        11,
        {
          url: 'https://www.bilibili.com/video/BV1funny999',
          title: '爆笑段子合集',
          pageType: 'content',
          snippet: '年度搞笑视频盘点',
        },
        t0 + 20_000,
      );
      expect(secondOff.intervention).toBe('fullscreen_shield');
      expect(secondOff.shieldTrigger).toBe('consecutive_off_track');
      expect((await getRuntimeState()).session?.consecutiveOffTrackCount).toBe(2);

      // Returning to an on_track page resets consecutiveOffTrackCount to 0
      stubLlmVerdict('on_track', 'Node.js 官方 API 文档');
      const backOnTrack = await evaluatePageCheck(
        12,
        {
          url: 'https://nodejs.org/api/http.html',
          title: 'HTTP | Node.js Docs',
          pageType: 'content',
          snippet: 'http.createServer documentation',
        },
        t0 + 30_000,
      );
      expect(backOnTrack.intervention).toBe('none');
      expect((await getRuntimeState()).session?.consecutiveOffTrackCount).toBe(0);

      // Visiting YouTube Shorts forwards homePolicy: 'immersive_feed' marker into LLM user prompt and never caches
      let capturedShortsUserPrompt = '';
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as {
            messages: Array<{ role: string; content: string }>;
          };
          capturedShortsUserPrompt = body.messages[1]?.content ?? '';
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content:
                      '{"status":"off_track","reason":"短视频刷屏与后端接口开发无关"}',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }),
      );

      const shortsRes = await evaluatePageCheck(
        13,
        {
          url: 'https://www.youtube.com/shorts/smooth123',
          title: 'Ranking smoothest moments - YouTube Shorts',
          pageType: 'feed',
          snippet: 'Ranking smoothest moments',
        },
        t0 + 35_000,
      );
      expect(capturedShortsUserPrompt).toContain(
        '高危属性：纯沉浸短视频刷屏流（immersive_feed）',
      );
      expect(shortsRes.verdict?.status).toBe('off_track');
      expect(shortsRes.canReloadPortal).toBe(false);
    });
  });

  describe('Phase 4 wrap-up completion, FOCUS_END UI_OPEN_WRAP_UP & sessionSnapshot persistence', () => {
    it('saves SessionLog on completeFocus even when takeaway is empty, and skips saving when skipWrapUp is true', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('排查 Vite 构建体积', undefined, t0);

      await updateRuntimeState((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              nudgeCount: 2,
              onTrackRefs: [
                {
                  title: 'Rollup Visualizer 文档',
                  url: 'https://github.com/btd/rollup-plugin-visualizer',
                  visitedAt: t0 + 30_000,
                },
              ],
            }
          : undefined,
      }));

      // Empty takeaway with !skipWrapUp still persists SessionLog with default onTrackRefs
      const completed = await completeFocus(
        { takeaway: '   ' },
        t0 + 18 * 60_000,
      );
      expect(completed.runtimeState).toEqual({ mode: 'idle' });
      expect(completed.log).toEqual({
        id: expect.any(String),
        intent: '排查 Vite 构建体积',
        startedAt: t0,
        endedAt: t0 + 18 * 60_000,
        durationMin: 18,
        takeaway: '',
        refs: [
          {
            title: 'Rollup Visualizer 文档',
            url: 'https://github.com/btd/rollup-plugin-visualizer',
          },
        ],
        nudgeCount: 2,
      });

      const logsAfterSave = await getSessionLogs();
      expect(logsAfterSave).toHaveLength(1);

      // skipWrapUp: true ends session cleanly without appending SessionLog
      await startFocus('快速看一眼 PR', undefined, t0 + 20 * 60_000);
      const skipped = await completeFocus(
        { skipWrapUp: true, takeaway: '不应被保存' },
        t0 + 25 * 60_000,
      );
      expect(skipped.runtimeState).toEqual({ mode: 'idle' });
      expect(skipped.log).toBeUndefined();
      expect(await getSessionLogs()).toHaveLength(1);
    });

    it('dispatches UI_OPEN_WRAP_UP with expired session snapshot on FOCUS_END when enableWrapUp is true, and persists later via sessionSnapshot', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ preferences: { enableWrapUp: true } });

      env.setActiveTabs([
        {
          id: 88,
          active: true,
          url: 'https://www.bilibili.com/video/BV1ltspice',
          index: 0,
          pinned: false,
          highlighted: true,
          windowId: 1,
          incognito: false,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          frozen: false,
          lastAccessed: t0,
          groupId: -1,
        },
      ]);

      const started = await startFocus('查电路仿真报错', 25, t0);
      const sessionId = started.session!.id;

      await updateRuntimeState((prev) => ({
        ...prev,
        session: prev.session
          ? {
              ...prev.session,
              nudgeCount: 1,
              onTrackRefs: [
                {
                  title: 'LTspice 接地报错解决',
                  url: 'https://example.com/ltspice-gnd',
                  visitedAt: t0 + 60_000,
                },
                {
                  title: 'SPICE 收敛性附录',
                  url: 'https://example.com/spice-appendix',
                  visitedAt: t0 + 120_000,
                },
              ],
            }
          : undefined,
      }));

      // Countdown naturally expires via FOCUS_END alarm
      const alarmRes = await handleSessionAlarm(
        ALARM_NAMES.FOCUS_END,
        t0 + 25 * 60_000,
      );

      expect(alarmRes.expired).toBe(true);
      expect(alarmRes.runtimeState.mode).toBe('idle');
      expect(alarmRes.runtimeState.pendingWrapUpSession?.id).toBe(sessionId);
      expect(alarmRes.expiredFocusSession?.id).toBe(sessionId);
      expect(alarmRes.wrapUpCommand?.tabId).toBe(88);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(1);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(88, {
        type: 'UI_OPEN_WRAP_UP',
        payload: {
          session: expect.objectContaining({
            id: sessionId,
            intent: '查电路仿真报错',
            nudgeCount: 1,
          }),
        },
      });

      // RuntimeState is already idle now; user finishes typing in WrapUpModal 2 minutes later and submits with sessionSnapshot
      const expiredSnapshot = alarmRes.expiredFocusSession!;
      const savedAfterExpiry = await completeFocus(
        {
          takeaway: '缺少 GND 节点导致矩阵奇异，补 GND 后收敛',
          refs: [
            {
              title: 'LTspice 接地报错解决',
              url: 'https://example.com/ltspice-gnd',
            },
          ],
          sessionSnapshot: expiredSnapshot,
        },
        t0 + 27 * 60_000,
      );

      expect(savedAfterExpiry.runtimeState).toEqual({ mode: 'idle' });
      expect(savedAfterExpiry.log).toEqual({
        id: sessionId,
        intent: '查电路仿真报错',
        startedAt: t0,
        endedAt: t0 + 27 * 60_000,
        // Timed 25m session caps focus duration at 25m even if modal was submitted 2m later
        durationMin: 25,
        takeaway: '缺少 GND 节点导致矩阵奇异，补 GND 后收敛',
        refs: [
          {
            title: 'LTspice 接地报错解决',
            url: 'https://example.com/ltspice-gnd',
          },
        ],
        nudgeCount: 1,
      });

      const persistedLogs = await getSessionLogs();
      expect(persistedLogs).toHaveLength(1);
      expect(persistedLogs[0]?.id).toBe(sessionId);
    });

    it('silently returns to idle on FOCUS_END without dispatching UI_OPEN_WRAP_UP when enableWrapUp is false', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ preferences: { enableWrapUp: false } });

      env.setActiveTabs([
        {
          id: 91,
          active: true,
          url: 'https://developer.mozilla.org/en-US/docs/Web/API',
          index: 0,
          pinned: false,
          highlighted: true,
          windowId: 1,
          incognito: false,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          frozen: false,
          lastAccessed: t0,
          groupId: -1,
        },
      ]);

      await startFocus('查 Web API 兼容性', 15, t0);
      const alarmRes = await handleSessionAlarm(
        ALARM_NAMES.FOCUS_END,
        t0 + 15 * 60_000,
      );

      expect(alarmRes.expired).toBe(true);
      expect(alarmRes.runtimeState).toEqual({ mode: 'idle' });
      expect(alarmRes.wrapUpCommand).toBeUndefined();
      expect(env.tabsApi.sendMessage).not.toHaveBeenCalled();
    });

    it('[QA-01] concurrent dual completeFocus calls with 99 historical logs produce 100 total logs without evicting the oldest record', async () => {
      const t0 = 1_700_000_000_000;
      await setSessionLogs(
        Array.from({ length: 99 }, (_, idx) => {
          const num = 99 - idx;
          return {
            id: `hist-${String(num).padStart(3, '0')}`,
            intent: `历史专注 ${num}`,
            startedAt: t0 - num * 120_000,
            endedAt: t0 - num * 120_000 + 60_000,
            durationMin: 25,
            takeaway: `历史结论 ${num}`,
            refs: [],
            nudgeCount: 0,
          };
        }),
      );
      expect(await getSessionLogs()).toHaveLength(99);

      const started = await startFocus('并发收尾保护验证', 20, t0);
      const sessionSnapshot = started.session!;

      // Expire naturally so pendingWrapUpSession is active in both Popup and Content Script
      await reconcileExpiredState(t0 + 20 * 60_000);

      const [firstComplete, secondComplete] = await Promise.all([
        completeFocus(
          {
            takeaway: '网页收尾提交结论',
            sessionSnapshot,
          },
          t0 + 21 * 60_000,
        ),
        completeFocus(
          {
            takeaway: 'Popup 并发重复提交结论',
            sessionSnapshot,
          },
          t0 + 21 * 60_000 + 50,
        ),
      ]);

      expect(firstComplete.runtimeState).toEqual({ mode: 'idle' });
      expect(secondComplete.runtimeState).toEqual({ mode: 'idle' });
      expect(firstComplete.log?.id).toBe(sessionSnapshot.id);
      expect(secondComplete.log?.id).toBe(sessionSnapshot.id);

      const logs = await getSessionLogs();
      expect(logs).toHaveLength(100);
      expect(logs.filter((item) => item.id === sessionSnapshot.id)).toHaveLength(
        1,
      );
      expect(logs[0]?.id).toBe(sessionSnapshot.id);
      // Oldest record hist-001 MUST still be at index 99
      expect(logs[99]?.id).toBe('hist-001');
    });

    it('[QA-02] preserves pendingWrapUpSession across SW restart when no eligible web tab exists or sendMessage fails, deduplicates confirmed tab delivery, and clears only on completeFocus', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ preferences: { enableWrapUp: true } });

      // User only has chrome://newtab and localhost dev page open when focus timer expires
      env.setActiveTabs([
        {
          id: 1,
          active: true,
          url: 'http://localhost:5173/dashboard',
          index: 0,
          pinned: false,
          highlighted: true,
          windowId: 1,
          incognito: false,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          frozen: false,
          lastAccessed: t0,
          groupId: -1,
        },
      ]);

      const started = await startFocus('编写本地组件库', 20, t0);
      const sessionId = started.session!.id;

      // 1. Timer expires while on privacy/localhost tab -> no UI_OPEN_WRAP_UP sent, pendingWrapUpSession persisted
      const alarmRes = await handleSessionAlarm(
        ALARM_NAMES.FOCUS_END,
        t0 + 20 * 60_000,
      );
      expect(alarmRes.expired).toBe(true);
      expect(alarmRes.wrapUpCommand).toBeUndefined();
      expect(env.tabsApi.sendMessage).not.toHaveBeenCalled();
      expect((await getRuntimeState()).pendingWrapUpSession?.id).toBe(sessionId);

      // 2. Simulate Service Worker restart wakeup (reconcileExpiredState + getStateSnapshot) while still no web tab
      const afterRestart = await getStateSnapshot(t0 + 21 * 60_000);
      expect(afterRestart.expired).toBe(false);
      expect(
        afterRestart.snapshot.runtimeState.pendingWrapUpSession?.id,
      ).toBe(sessionId);

      // 3. User opens ordinary web page on Tab 77, but content script is not mounted yet (1st sendMessage rejects)
      env.setActiveTabs([
        {
          id: 77,
          active: true,
          url: 'https://developer.mozilla.org/en-US/docs/Web',
          index: 0,
          pinned: false,
          highlighted: true,
          windowId: 1,
          incognito: false,
          selected: true,
          discarded: false,
          autoDiscardable: true,
          frozen: false,
          lastAccessed: t0 + 22 * 60_000,
          groupId: -1,
        },
      ]);
      env.tabsApi.sendMessage.mockRejectedValueOnce(
        new Error('Could not establish connection. Receiving end does not exist.'),
      );

      const failedDelivery = await dispatchExpiredFocusWrapUp(
        afterRestart.snapshot.runtimeState.pendingWrapUpSession!,
        77,
      );
      expect(failedDelivery).toBeUndefined();
      // pendingWrapUpSession MUST NOT be cleared on failed delivery
      expect((await getRuntimeState()).pendingWrapUpSession?.id).toBe(sessionId);

      // 4. Content script finishes mounting and confirms delivery ({ delivered: true })
      env.tabsApi.sendMessage.mockResolvedValueOnce({
        delivered: true,
      } as unknown as undefined);
      const confirmedDelivery = await dispatchExpiredFocusWrapUp(
        (await getRuntimeState()).pendingWrapUpSession!,
        77,
      );
      expect(confirmedDelivery?.tabId).toBe(77);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(2);
      // pendingWrapUpSession remains persisted until user actually saves or skips
      expect((await getRuntimeState()).pendingWrapUpSession?.id).toBe(sessionId);

      // 5. Subsequent poll/activation on the same Tab 77 does NOT spam duplicate UI_OPEN_WRAP_UP
      const duplicateOnSameTab = await dispatchExpiredFocusWrapUp(
        (await getRuntimeState()).pendingWrapUpSession!,
        77,
      );
      expect(duplicateOnSameTab).toBeUndefined();
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(2);

      // 6. User clicks "跳过直接结束" (skipWrapUp: true) -> atomically clears pendingWrapUpSession
      const skipped = await completeFocus(
        {
          skipWrapUp: true,
          sessionSnapshot: (await getRuntimeState()).pendingWrapUpSession,
        },
        t0 + 23 * 60_000,
      );
      expect(skipped.runtimeState).toEqual({ mode: 'idle' });
      expect((await getRuntimeState()).pendingWrapUpSession).toBeUndefined();
    });

    it('[QA-05] evaluatePageCheck treats truncated unclosed <think> JSON drafts as degraded uncertain without nudging or caching', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ api: { apiKey: 'sk-think-guard-test' } });
      await startFocus('查 React 编译器文档', undefined, t0);

      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: {
                    role: 'assistant',
                    content:
                      '<think>初步猜测 {"status":"off_track","reason":"看似娱乐"} 仍在核对 React Compiler 标题...',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );

      const res = await evaluatePageCheck(
        3,
        {
          url: 'https://react.dev/learn/react-compiler',
          title: 'React Compiler – React',
          pageType: 'content',
          snippet: 'React Compiler automatically memoizes components and hooks.',
        },
        t0 + 5_000,
      );

      expect(res.layer).toBe('llm');
      expect(res.verdict).toEqual({
        status: 'uncertain',
        reason: '模型思考未完成，已默认放行',
        judgedAt: t0 + 5_000,
        degraded: true,
      });
      expect(res.intervention).toBe('none');
      expect(res.pill?.indicator).toBe('degraded');

      const state = await getRuntimeState();
      expect(state.session?.consecutiveOffTrackCount).toBe(0);
      expect(state.session?.passedUrlCache).toEqual({});
    });
  });

  describe('Phase 6 browser cold-startup prompt modes (first_web_page / startup_page / off)', () => {
    function makeMockTab(
      id: number,
      url: string,
      active = true,
    ): chrome.tabs.Tab {
      return {
        id,
        url,
        active,
        index: 0,
        pinned: false,
        highlighted: active,
        windowId: 1,
        incognito: false,
        selected: active,
        discarded: false,
        autoDiscardable: true,
        frozen: false,
        lastAccessed: 1_700_000_000_000,
        groupId: -1,
      };
    }

    it('first_web_page mode (default): sets pendingStartupPrompt on newtab startup, skips privacy pages, prompts on first web page, and clears on dismiss/focus/leisure', async () => {
      const t0 = 1_700_000_000_000;
      // Cold boot on chrome://newtab
      env.setActiveTabs([makeMockTab(1, 'chrome://newtab/', true)]);

      const bootRes = await handleBrowserStartup(t0);
      expect(bootRes.startupMode).toBe('first_web_page');
      expect(bootRes.runtimeState).toEqual({
        mode: 'idle',
        pendingStartupPrompt: true,
      });
      expect(bootRes.promptedTabId).toBeUndefined();
      expect(env.tabsApi.create).not.toHaveBeenCalled();
      expect(env.tabsApi.sendMessage).not.toHaveBeenCalled();

      // Visiting Layer 1 privacy URL (localhost / login) must NOT trigger startup prompt and keeps pendingStartupPrompt
      const localDevCheck = await checkIdleHighRisk(
        'http://localhost:5173/',
        t0 + 2_000,
      );
      expect(localDevCheck.shouldPromptStartup).toBe(false);
      expect(localDevCheck.shouldPromptIntent).toBe(false);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Visiting first ordinary non-privacy web page triggers shouldPromptStartup: true
      const firstWebCheck = await checkIdleHighRisk(
        'https://developer.mozilla.org/en-US/docs/Web',
        t0 + 5_000,
      );
      expect(firstWebCheck.shouldPromptStartup).toBe(true);
      expect(firstWebCheck.shouldPromptIntent).toBe(false);

      // User clicks "这次先跳过" -> dismissStartupPrompt clears pendingStartupPrompt
      const afterSkip = await dismissStartupPrompt(t0 + 6_000);
      expect(afterSkip).toEqual({ mode: 'idle' });
      expect(afterSkip.pendingStartupPrompt).toBeUndefined();

      const secondWebCheck = await checkIdleHighRisk(
        'https://github.com/wxt-dev/wxt',
        t0 + 10_000,
      );
      expect(secondWebCheck.shouldPromptStartup).toBe(false);

      // Cold boot with session-restored active web tab immediately dispatches UI_OPEN_INTENT_CARD({ source: 'startup' })
      env.setActiveTabs([
        makeMockTab(12, 'https://github.com/wxt-dev/wxt', true),
      ]);
      const restoredBoot = await handleBrowserStartup(t0 + 60_000);
      expect(restoredBoot.promptedTabId).toBe(12);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(12, {
        type: 'UI_OPEN_INTENT_CARD',
        payload: { source: 'startup' },
      });

      // Choosing startFocus or startLeisure also immediately clears pendingStartupPrompt
      const focused = await startFocus('阅读 WXT 源码', 25, t0 + 62_000);
      expect(focused.pendingStartupPrompt).toBeUndefined();
      await cancelFocus(t0 + 65_000);

      await handleBrowserStartup(t0 + 70_000);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);
      const leisured = await startLeisure({ durationMin: 15 }, t0 + 71_000);
      expect(leisured.pendingStartupPrompt).toBeUndefined();
    });

    it('startup_page mode: opens startup-prompt.html once on cold startup without duplicating existing startup-prompt tab', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });
      env.setActiveTabs([makeMockTab(1, 'chrome://newtab/', true)]);

      const firstBoot = await handleBrowserStartup(t0);
      expect(firstBoot.startupMode).toBe('startup_page');
      expect(firstBoot.openedStartupPage).toBe(true);
      expect(firstBoot.runtimeState.pendingStartupPrompt).toBe(true);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
      expect(env.tabsApi.create).toHaveBeenCalledWith({
        url: 'chrome-extension://test-ext-id/startup-prompt.html',
        active: true,
      });

      // Calling handleBrowserStartup again while startup-prompt.html is already open does NOT create a duplicate tab
      const duplicateBoot = await handleBrowserStartup(t0 + 1_000);
      expect(duplicateBoot.openedStartupPage).toBe(false);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
    });

    it('off mode or active unexpired session: does not set pendingStartupPrompt or open startup prompt', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'off' },
      });
      env.setActiveTabs([makeMockTab(1, 'https://example.com/', true)]);

      const offBoot = await handleBrowserStartup(t0);
      expect(offBoot.startupMode).toBe('off');
      expect(offBoot.runtimeState).toEqual({ mode: 'idle' });
      expect(env.tabsApi.create).not.toHaveBeenCalled();
      expect(env.tabsApi.sendMessage).not.toHaveBeenCalled();

      // Switch back to first_web_page, but start a 30m leisure session: cold boot at +10m stays in leisure without prompting
      await updateUserSettings({
        preferences: { startupPromptMode: 'first_web_page' },
      });
      await startLeisure(30, t0);
      const midLeisureBoot = await handleBrowserStartup(t0 + 10 * 60_000);
      expect(midLeisureBoot.runtimeState.mode).toBe('leisure');
      expect(midLeisureBoot.runtimeState.pendingStartupPrompt).toBeUndefined();

      // Cold boot at +35m after leisure expired reconciles back to idle and triggers startup prompt
      const postExpiryBoot = await handleBrowserStartup(t0 + 35 * 60_000);
      expect(postExpiryBoot.expired).toBe(true);
      expect(postExpiryBoot.runtimeState).toEqual({
        mode: 'idle',
        pendingStartupPrompt: true,
      });
      expect(postExpiryBoot.promptedTabId).toBe(1);
    });

    it('[QA-12] startup_page mode deduplicates startup-prompt.html across ALL windows and focuses the existing window instead of opening a 2nd tab', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });

      // Window 1 already has startup-prompt.html (inactive tab 101), while currently focused Window 2 has https://example.com (tab 202)
      env.setCurrentWindowId(2);
      env.setActiveTabs([
        {
          ...makeMockTab(
            101,
            'chrome-extension://test-ext-id/startup-prompt.html',
            false,
          ),
          windowId: 1,
        },
        {
          ...makeMockTab(202, 'https://example.com/', true),
          windowId: 2,
        },
      ]);

      const bootRes = await handleBrowserStartup(t0);
      expect(bootRes.startupMode).toBe('startup_page');
      expect(bootRes.openedStartupPage).toBe(false);
      expect(env.tabsApi.create).not.toHaveBeenCalled();
      expect(env.tabsApi.update).toHaveBeenCalledWith(101, { active: true });
      expect(env.windowsApi.update).toHaveBeenCalledWith(1, { focused: true });
      expect(env.getCurrentWindowId()).toBe(1);
    });

    it('[QA-13] startup_page mode retries with bounded attempts when cold-startup window is not ready yet, then stops after opening or hitting max retries', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });
      env.setActiveTabs([]);

      // 1. Cold startup: window not ready -> chrome.tabs.create throws
      env.tabsApi.create.mockRejectedValueOnce(new Error('No current window'));
      const initialBoot = await handleBrowserStartup(t0);
      expect(initialBoot.openedStartupPage).toBe(false);
      expect(initialBoot.runtimeState.pendingStartupPrompt).toBe(true);

      // 2. Retry #1 (e.g. windows.onCreated before tab strip ready): still throws
      env.tabsApi.create.mockRejectedValueOnce(
        new Error('Window tab strip not ready'),
      );
      const retry1 = await retryPendingStartupPageIfNeeded(t0 + 200);
      expect(retry1.attempted).toBe(true);
      expect(retry1.openedStartupPage).toBe(false);
      expect(retry1.retryAttempts).toBe(1);

      // 3. Retry #2 (window ready, simultaneous windows.onCreated / tabs.onCreated / tabs.onActivated): succeeds once without duplicating
      env.setActiveTabs([makeMockTab(1, 'chrome://newtab/', true)]);
      const [retry2, concurrentFollowUp] = await Promise.all([
        retryPendingStartupPageIfNeeded(t0 + 500),
        retryPendingStartupPageIfNeeded(t0 + 505),
      ]);
      expect(retry2.attempted).toBe(true);
      expect(retry2.openedStartupPage).toBe(true);
      expect(retry2.retryAttempts).toBe(2);
      expect(concurrentFollowUp.attempted).toBe(false);
      expect(concurrentFollowUp.openedStartupPage).toBe(false);
      // Total create calls: 1 (initial boot) + 1 (retry1) + 1 (retry2) = 3
      expect(env.tabsApi.create).toHaveBeenCalledTimes(3);

      // 4. Bounded cap verification: if create always fails, stops strictly after MAX_STARTUP_PAGE_RETRY_ATTEMPTS (3) retries
      env.setActiveTabs([]);
      env.tabsApi.create.mockReset();
      env.tabsApi.create.mockRejectedValue(new Error('Persistent no window'));

      await handleBrowserStartup(t0 + 10_000);
      for (let i = 1; i <= MAX_STARTUP_PAGE_RETRY_ATTEMPTS; i += 1) {
        const res = await retryPendingStartupPageIfNeeded(t0 + 10_000 + i * 100);
        expect(res.attempted).toBe(true);
        expect(res.openedStartupPage).toBe(false);
        expect(res.retryAttempts).toBe(i);
      }

      // 4th retry attempt MUST NOT call chrome.tabs.create again
      const overCap = await retryPendingStartupPageIfNeeded(t0 + 11_000);
      expect(overCap.attempted).toBe(false);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(
        1 + MAX_STARTUP_PAGE_RETRY_ATTEMPTS,
      );
    });

    it('[QA-15] switching startupPromptMode to off immediately clears stale pendingStartupPrompt so re-enabling first_web_page does not falsely prompt', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'first_web_page' },
      });
      env.setActiveTabs([makeMockTab(1, 'chrome://newtab/', true)]);

      await handleBrowserStartup(t0);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // User switches startupPromptMode to 'off', then later back to 'first_web_page' without restarting browser
      await updateUserSettings({
        preferences: { startupPromptMode: 'off' },
      });
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();

      await updateUserSettings({
        preferences: { startupPromptMode: 'first_web_page' },
      });
      const webCheck = await checkIdleHighRisk(
        'https://developer.mozilla.org/en-US/docs/Web',
        t0 + 5_000,
      );
      expect(webCheck.shouldPromptStartup).toBe(false);

      // Double fallback: even if raw RuntimeState had residual pendingStartupPrompt while mode is 'off', checkIdleHighRisk & handleBrowserStartup clear it
      await updateUserSettings({
        preferences: { startupPromptMode: 'off' },
      });
      await setRuntimeState({ mode: 'idle', pendingStartupPrompt: true });
      const fallbackCheck = await checkIdleHighRisk(
        'https://developer.mozilla.org/en-US/docs/Web',
        t0 + 6_000,
      );
      expect(fallbackCheck.shouldPromptStartup).toBe(false);
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();

      await setRuntimeState({ mode: 'idle', pendingStartupPrompt: true });
      const fallbackBoot = await handleBrowserStartup(t0 + 7_000);
      expect(fallbackBoot.runtimeState.pendingStartupPrompt).toBeUndefined();
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();
    });

    it('[N-01] preserves pendingWrapUpSession across startLeisure, endLeisure, startFocus, switchIntent, cancelFocus, dismissStartupPrompt, and enableWrapUp=false reconcile until completeFocus matches session.id', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { enableWrapUp: true, startupPromptMode: 'first_web_page' },
      });

      // 1. Session A expires naturally -> captured into pendingWrapUpSession
      const startedA = await startFocus('旧会话 A：查运放振荡', 20, t0);
      const sessionA = startedA.session!;
      const expiredA = await reconcileExpiredState(t0 + 20 * 60_000);
      expect(expiredA.expired).toBe(true);
      expect(expiredA.runtimeState.pendingWrapUpSession?.id).toBe(sessionA.id);

      // 2. Cold startup + dismissStartupPrompt preserves pendingWrapUpSession
      await handleBrowserStartup(t0 + 21 * 60_000);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);
      expect((await getRuntimeState()).pendingWrapUpSession?.id).toBe(
        sessionA.id,
      );
      const afterDismiss = await dismissStartupPrompt(t0 + 21 * 60_000 + 500);
      expect(afterDismiss.pendingStartupPrompt).toBeUndefined();
      expect(afterDismiss.pendingWrapUpSession?.id).toBe(sessionA.id);

      // 3. Entering leisure and ending leisure (or leisure expiring naturally) preserves pendingWrapUpSession
      const inLeisure = await startLeisure(15, t0 + 22 * 60_000);
      expect(inLeisure.mode).toBe('leisure');
      expect(inLeisure.pendingWrapUpSession?.id).toBe(sessionA.id);

      const afterEndLeisure = await endLeisure(t0 + 25 * 60_000);
      expect(afterEndLeisure.mode).toBe('idle');
      expect(afterEndLeisure.pendingWrapUpSession?.id).toBe(sessionA.id);

      await startLeisure(10, t0 + 26 * 60_000);
      const afterLeisureExpiry = await reconcileExpiredState(t0 + 37 * 60_000);
      expect(afterLeisureExpiry.expired).toBe(true);
      expect(afterLeisureExpiry.runtimeState.mode).toBe('idle');
      expect(afterLeisureExpiry.runtimeState.pendingWrapUpSession?.id).toBe(
        sessionA.id,
      );

      // 4. Starting a new focus session, switching intent, and cancelling focus all preserve Session A's pendingWrapUpSession
      const inFocusB = await startFocus('新会话 B：看数据手册', 30, t0 + 38 * 60_000);
      expect(inFocusB.mode).toBe('focusing');
      expect(inFocusB.pendingWrapUpSession?.id).toBe(sessionA.id);

      const afterSwitchB = await switchIntent('新会话 B2：改原理图', t0 + 39 * 60_000);
      expect(afterSwitchB.pendingWrapUpSession?.id).toBe(sessionA.id);

      const afterCancelB = await cancelFocus(t0 + 40 * 60_000);
      expect(afterCancelB.mode).toBe('idle');
      expect(afterCancelB.pendingWrapUpSession?.id).toBe(sessionA.id);

      // 5. Turning enableWrapUp = false MUST NOT clear previously captured Session A,
      // and if Session C expires while enableWrapUp === false, Session C does NOT overwrite Session A!
      await updateUserSettings({ preferences: { enableWrapUp: false } });
      const idleReconcileWithWrapOff = await reconcileExpiredState(
        t0 + 41 * 60_000,
      );
      expect(
        idleReconcileWithWrapOff.runtimeState.pendingWrapUpSession?.id,
      ).toBe(sessionA.id);

      await startFocus('新会话 C：关闭收尾期间的计时专注', 15, t0 + 42 * 60_000);
      const expiredCWithWrapOff = await reconcileExpiredState(t0 + 58 * 60_000);
      expect(expiredCWithWrapOff.expired).toBe(true);
      expect(expiredCWithWrapOff.runtimeState.mode).toBe('idle');
      // Pre-existing Session A is STILL preserved!
      expect(expiredCWithWrapOff.runtimeState.pendingWrapUpSession?.id).toBe(
        sessionA.id,
      );

      // 6. Completing an unrelated active Session D does NOT clear Session A's pendingWrapUpSession
      await updateUserSettings({ preferences: { enableWrapUp: true } });
      const startedD = await startFocus('新会话 D：单独手动完成', undefined, t0 + 60 * 60_000);
      const sessionD = startedD.session!;
      const completedD = await completeFocus(
        { takeaway: '会话 D 已完成', sessionSnapshot: sessionD },
        t0 + 65 * 60_000,
      );
      expect(completedD.runtimeState.mode).toBe('idle');
      expect(completedD.runtimeState.pendingWrapUpSession?.id).toBe(
        sessionA.id,
      );

      // 7. Finally, saving Session A (even while user is in leisure mode!) atomically clears pendingWrapUpSession without interrupting leisure
      await startLeisure(20, t0 + 66 * 60_000);
      const completedA = await completeFocus(
        { takeaway: '补交旧会话 A 结论', sessionSnapshot: sessionA },
        t0 + 67 * 60_000,
      );
      expect(completedA.log?.id).toBe(sessionA.id);
      expect(completedA.runtimeState.mode).toBe('leisure');
      expect(completedA.runtimeState.pendingWrapUpSession).toBeUndefined();
      expect(completedA.runtimeState.pendingWrapUpQueue).toBeUndefined();
      expect((await getRuntimeState()).pendingWrapUpSession).toBeUndefined();
      expect((await getRuntimeState()).pendingWrapUpQueue).toBeUndefined();
    });

    it('[N-01] queues overlapping naturally expired sessions [B, A] without losing Session A or its refs, promotes A after either saving B or skipping B, and persists A refs + history', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { enableWrapUp: true, startupPromptMode: 'first_web_page' },
      });
      env.setActiveTabs([
        makeMockTab(77, 'https://developer.mozilla.org/en-US/docs/Web', true),
      ]);
      env.tabsApi.sendMessage.mockResolvedValue({
        delivered: true,
      } as unknown as undefined);

      // Helper to produce an overlapping 2-session pending queue [B, A] where A carries 1 reference link
      const buildOverlappingExpiredPair = async (
        baseTime: number,
        suffix: string,
      ) => {
        // 1. Start Session A, record 1 on-track reference link, and let Session A expire naturally
        await startFocus(`会话 A（${suffix}）：查 LTspice 收敛报错`, 20, baseTime);
        await whitelistCurrentPage(
          77,
          {
            url: `https://example.com/ltspice-ref-a-${suffix}?utm_source=test`,
            title: `LTspice 接地参考点教程 (${suffix})`,
          },
          baseTime + 2 * 60_000,
        );

        const expiredA = await handleSessionAlarm(
          ALARM_NAMES.FOCUS_END,
          baseTime + 20 * 60_000,
        );
        expect(expiredA.expired).toBe(true);
        const sessionA = expiredA.expiredFocusSession!;
        expect(sessionA.onTrackRefs).toEqual([
          {
            title: `LTspice 接地参考点教程 (${suffix})`,
            url: `https://example.com/ltspice-ref-a-${suffix}`,
            visitedAt: baseTime + 2 * 60_000,
          },
        ]);
        expect(expiredA.runtimeState.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
          sessionA.id,
        ]);
        expect(expiredA.runtimeState.pendingWrapUpSession?.id).toBe(sessionA.id);
        expect(expiredA.wrapUpCommand?.tabId).toBe(77);

        // 2. Without saving or skipping Session A, start Session B and let Session B also expire naturally
        const startedB = await startFocus(
          `会话 B（${suffix}）：查运放相位裕度`,
          15,
          baseTime + 25 * 60_000,
        );
        expect(startedB.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
          sessionA.id,
        ]);
        await whitelistCurrentPage(
          77,
          {
            url: `https://example.com/opamp-ref-b-${suffix}`,
            title: `运放稳定性笔记 (${suffix})`,
          },
          baseTime + 28 * 60_000,
        );

        const expiredB = await handleSessionAlarm(
          ALARM_NAMES.FOCUS_END,
          baseTime + 40 * 60_000,
        );
        expect(expiredB.expired).toBe(true);
        const sessionB = expiredB.expiredFocusSession!;

        // 3. Assert BOTH Session B and Session A remain persisted in pendingWrapUpQueue ([B, A]), A is NOT overwritten!
        const persisted = await getRuntimeState();
        expect(persisted.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
          sessionB.id,
          sessionA.id,
        ]);
        expect(persisted.pendingWrapUpSession?.id).toBe(sessionB.id);
        expect(persisted.pendingWrapUpQueue?.[1]?.onTrackRefs).toEqual([
          {
            title: `LTspice 接地参考点教程 (${suffix})`,
            url: `https://example.com/ltspice-ref-a-${suffix}`,
            visitedAt: baseTime + 2 * 60_000,
          },
        ]);
        // B's UI_OPEN_WRAP_UP was delivered to Tab 77 (replacing A's earlier modal on Tab 77)
        expect(expiredB.wrapUpCommand?.command.payload.session.id).toBe(
          sessionB.id,
        );

        return { sessionA, sessionB };
      };

      // ======================== Branch 1: Save B -> promotes A -> Save A ========================
      await setSessionLogs([]);
      const branch1 = await buildOverlappingExpiredPair(t0, 'save-branch');

      // Also verify multi-item queue [B, A] survives startFocus -> switchIntent -> cancelFocus -> startLeisure -> endLeisure -> cold startup + dismissStartupPrompt intact
      await startFocus('临时专注 C', 10, t0 + 41 * 60_000);
      await switchIntent('临时专注 C2', t0 + 42 * 60_000);
      await cancelFocus(t0 + 43 * 60_000);
      await startLeisure(10, t0 + 44 * 60_000);
      await endLeisure(t0 + 45 * 60_000);
      await handleBrowserStartup(t0 + 46 * 60_000);
      const afterTransitions = await dismissStartupPrompt(t0 + 46 * 60_000 + 500);
      expect(afterTransitions.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
        branch1.sessionB.id,
        branch1.sessionA.id,
      ]);
      expect(afterTransitions.pendingWrapUpSession?.id).toBe(
        branch1.sessionB.id,
      );

      // Save B first -> queue removes ONLY B and promotes A to pendingWrapUpSession
      const savedB = await completeFocus(
        {
          takeaway: '相位裕度不足 45 度需加补偿电容',
          sessionSnapshot: branch1.sessionB,
        },
        t0 + 47 * 60_000,
      );
      expect(savedB.log?.id).toBe(branch1.sessionB.id);
      expect(savedB.runtimeState.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
        branch1.sessionA.id,
      ]);
      expect(savedB.runtimeState.pendingWrapUpSession?.id).toBe(
        branch1.sessionA.id,
      );
      expect(savedB.runtimeState.pendingWrapUpSession?.onTrackRefs).toEqual([
        {
          title: 'LTspice 接地参考点教程 (save-branch)',
          url: 'https://example.com/ltspice-ref-a-save-branch',
          visitedAt: t0 + 2 * 60_000,
        },
      ]);

      // Promoted A can also be re-delivered to Tab 77 (even though Tab 77 originally received A before B replaced it!)
      const redeliveredA = await dispatchExpiredFocusWrapUp(
        savedB.runtimeState.pendingWrapUpSession!,
        77,
      );
      expect(redeliveredA?.tabId).toBe(77);
      expect(redeliveredA?.command.payload.session.id).toBe(
        branch1.sessionA.id,
      );

      // Now save A -> A's takeaway AND reference link are persisted into SessionLogs, and queue becomes empty
      const savedA1 = await completeFocus(
        {
          takeaway: '补 GND 参考点后收敛恢复正常',
          sessionSnapshot: savedB.runtimeState.pendingWrapUpSession,
        },
        t0 + 48 * 60_000,
      );
      expect(savedA1.log?.id).toBe(branch1.sessionA.id);
      expect(savedA1.log?.refs).toEqual([
        {
          title: 'LTspice 接地参考点教程 (save-branch)',
          url: 'https://example.com/ltspice-ref-a-save-branch',
        },
      ]);
      expect(savedA1.runtimeState.pendingWrapUpSession).toBeUndefined();
      expect(savedA1.runtimeState.pendingWrapUpQueue).toBeUndefined();

      const logsAfterBranch1 = await getSessionLogs();
      expect(logsAfterBranch1.map((l) => l.id)).toEqual([
        branch1.sessionA.id,
        branch1.sessionB.id,
      ]);
      expect(logsAfterBranch1[0]?.refs).toEqual([
        {
          title: 'LTspice 接地参考点教程 (save-branch)',
          url: 'https://example.com/ltspice-ref-a-save-branch',
        },
      ]);

      // ======================== Branch 2: Skip B -> promotes A -> Save A ========================
      await setSessionLogs([]);
      const t1 = t0 + 100 * 60_000;
      const branch2 = await buildOverlappingExpiredPair(t1, 'skip-branch');

      (
        globalThis as typeof globalThis & {
          defineBackground?: (fn: () => void) => () => void;
        }
      ).defineBackground ??= (fn) => fn;
      const { dispatchBackgroundRequest } = await import(
        '../entrypoints/background'
      );
      env.tabsApi.sendMessage.mockClear();

      // Skip B via background COMPLETE_FOCUS handler -> B is NOT saved to logs, A is promoted AND dispatched to Tab 77
      const skippedBRes = (await dispatchBackgroundRequest(
        {
          type: 'COMPLETE_FOCUS',
          payload: {
            skipWrapUp: true,
            sessionSnapshot: branch2.sessionB,
          },
        },
        { tab: { id: 77 } as chrome.tabs.Tab } as chrome.runtime.MessageSender,
      )) as Awaited<ReturnType<typeof completeFocus>>;

      expect(skippedBRes.log).toBeUndefined();
      expect(
        skippedBRes.runtimeState.pendingWrapUpQueue?.map((s) => s.id),
      ).toEqual([branch2.sessionA.id]);
      expect(skippedBRes.runtimeState.pendingWrapUpSession?.id).toBe(
        branch2.sessionA.id,
      );

      // Flush background post-broadcast delivery task
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(77, {
        type: 'UI_OPEN_WRAP_UP',
        payload: { session: skippedBRes.runtimeState.pendingWrapUpSession },
      });
      expect(await getSessionLogs()).toHaveLength(0);

      // Save promoted Session A -> A's reference link and takeaway land cleanly in SessionLogs
      const savedA2 = await completeFocus(
        {
          takeaway: '跳过会话 B 后完整保存会话 A 笔记',
          sessionSnapshot: skippedBRes.runtimeState.pendingWrapUpSession,
        },
        t1 + 45 * 60_000,
      );
      expect(savedA2.log?.id).toBe(branch2.sessionA.id);
      expect(savedA2.runtimeState.pendingWrapUpSession).toBeUndefined();
      expect(savedA2.runtimeState.pendingWrapUpQueue).toBeUndefined();

      const logsAfterBranch2 = await getSessionLogs();
      expect(logsAfterBranch2).toHaveLength(1);
      expect(logsAfterBranch2[0]?.id).toBe(branch2.sessionA.id);
      expect(logsAfterBranch2[0]?.takeaway).toBe(
        '跳过会话 B 后完整保存会话 A 笔记',
      );
      expect(logsAfterBranch2[0]?.refs).toEqual([
        {
          title: 'LTspice 接地参考点教程 (skip-branch)',
          url: 'https://example.com/ltspice-ref-a-skip-branch',
        },
      ]);

      // Pure helper deduplication & legacy single-field promotion check
      const dedupedHelperQueue = enqueuePendingWrapUp(
        undefined,
        branch2.sessionA,
        branch2.sessionA,
      );
      expect(dedupedHelperQueue.map((s) => s.id)).toEqual([
        branch2.sessionA.id,
      ]);
      expect(
        removePendingWrapUpById(
          [branch2.sessionB, branch2.sessionA],
          branch2.sessionB,
          branch2.sessionB.id,
        ).map((s) => s.id),
      ).toEqual([branch2.sessionA.id]);
    });

    it('[N-03] deduplicates navigating startup-prompt tab via pendingUrl when url is about:blank (ignoring preview=1) and never calls tabs.create when tabs.query fails', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });

      // Part A: Existing formal startup tab is still loading (url = 'about:blank', pendingUrl = '.../startup-prompt.html')
      env.setCurrentWindowId(2);
      env.setActiveTabs([
        {
          ...makeMockTab(301, 'about:blank', false),
          windowId: 1,
          pendingUrl: 'chrome-extension://test-ext-id/startup-prompt.html',
        } as chrome.tabs.Tab,
        {
          ...makeMockTab(302, 'https://example.com/', true),
          windowId: 2,
        },
      ]);

      const pendingUrlBoot = await handleBrowserStartup(t0);
      expect(pendingUrlBoot.openedStartupPage).toBe(false);
      expect(env.tabsApi.create).not.toHaveBeenCalled();
      expect(env.tabsApi.update).toHaveBeenCalledWith(301, { active: true });
      expect(env.windowsApi.update).toHaveBeenCalledWith(1, { focused: true });

      // Contrast: a preview tab with url='about:blank' & pendingUrl='.../startup-prompt.html?preview=1' is NOT treated as formal startup tab
      env.tabsApi.create.mockClear();
      env.setActiveTabs([
        {
          ...makeMockTab(305, 'about:blank', true),
          windowId: 1,
          pendingUrl:
            'chrome-extension://test-ext-id/startup-prompt.html?preview=1',
        } as chrome.tabs.Tab,
      ]);
      const previewOnlyBoot = await handleBrowserStartup(t0 + 2_000);
      expect(previewOnlyBoot.openedStartupPage).toBe(true);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);

      // Part B: When chrome.tabs.query rejects, NEVER blindly call chrome.tabs.create; wait for bounded retry to query cleanly
      env.tabsApi.create.mockClear();
      env.tabsApi.update.mockClear();
      env.setActiveTabs([
        makeMockTab(
          401,
          'chrome-extension://test-ext-id/startup-prompt.html',
          false,
        ),
      ]);

      env.tabsApi.query.mockRejectedValueOnce(
        new Error('Tabs API temporarily unavailable during startup'),
      );
      const queryFailedBoot = await handleBrowserStartup(t0 + 10_000);
      expect(queryFailedBoot.openedStartupPage).toBe(false);
      expect(queryFailedBoot.runtimeState.pendingStartupPrompt).toBe(true);
      expect(env.tabsApi.create).not.toHaveBeenCalled();

      // Retry #1 also encounters transient tabs.query error -> still MUST NOT call tabs.create
      env.tabsApi.query.mockRejectedValueOnce(
        new Error('Tabs query still initializing'),
      );
      const retry1 = await retryPendingStartupPageIfNeeded(t0 + 10_200);
      expect(retry1.attempted).toBe(true);
      expect(retry1.openedStartupPage).toBe(false);
      expect(retry1.retryAttempts).toBe(1);
      expect(env.tabsApi.create).not.toHaveBeenCalled();

      // Retry #2 succeeds in querying tabs -> discovers existing tab 401 and focuses it without creating a duplicate!
      const retry2 = await retryPendingStartupPageIfNeeded(t0 + 10_500);
      expect(retry2.attempted).toBe(true);
      expect(retry2.openedStartupPage).toBe(false);
      expect(retry2.existingTabId).toBe(401);
      expect(env.tabsApi.create).not.toHaveBeenCalled();
      expect(env.tabsApi.update).toHaveBeenCalledWith(401, { active: true });
    });

    it('[N-05] clearDeliveredWrapUpTab and background navigation/reload listeners allow re-delivering pendingWrapUpSession to the same tab after reload or top-frame navigation', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ preferences: { enableWrapUp: true } });

      env.setActiveTabs([
        makeMockTab(77, 'https://developer.mozilla.org/en-US/docs/Web', true),
      ]);

      const started = await startFocus('测试同 Tab 刷新恢复收尾弹窗', 20, t0);
      const expired = await reconcileExpiredState(t0 + 20 * 60_000);
      const pending = expired.runtimeState.pendingWrapUpSession!;
      expect(pending.id).toBe(started.session!.id);

      // 1. Initial delivery to Tab 77 succeeds
      env.tabsApi.sendMessage.mockResolvedValue({
        delivered: true,
      } as unknown as undefined);
      const firstDelivery = await dispatchExpiredFocusWrapUp(pending, 77);
      expect(firstDelivery?.tabId).toBe(77);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(1);

      // Duplicate dispatch in same document is suppressed
      expect(await dispatchExpiredFocusWrapUp(pending, 77)).toBeUndefined();
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(1);

      // 2. Boot real background listeners (tabs.onUpdated / webNavigation.onCommitted / tabs.onRemoved)
      let onTabUpdatedListener:
        | ((tabId: number, changeInfo: { status?: string }) => void)
        | undefined;
      let onCommittedListener:
        | ((details: { tabId: number; frameId: number; url: string }) => void)
        | undefined;

      const chromeMock = globalThis.chrome as unknown as {
        tabs: Record<string, unknown>;
        webNavigation: Record<string, unknown>;
        runtime: Record<string, unknown>;
        alarms: Record<string, unknown>;
        commands: Record<string, unknown>;
      };
      chromeMock.tabs.onUpdated = {
        addListener: vi.fn(
          (fn: (tabId: number, changeInfo: { status?: string }) => void) => {
            onTabUpdatedListener = fn;
          },
        ),
      };
      chromeMock.tabs.onRemoved = {
        addListener: vi.fn(),
      };
      chromeMock.webNavigation = {
        onCommitted: {
          addListener: vi.fn(
            (
              fn: (details: {
                tabId: number;
                frameId: number;
                url: string;
              }) => void,
            ) => {
              onCommittedListener = fn;
            },
          ),
        },
        onHistoryStateUpdated: { addListener: vi.fn() },
      };
      chromeMock.runtime.onInstalled = { addListener: vi.fn() };
      chromeMock.runtime.onStartup = { addListener: vi.fn() };
      chromeMock.runtime.onMessage = { addListener: vi.fn() };
      chromeMock.alarms.onAlarm = { addListener: vi.fn() };
      chromeMock.commands = { onCommand: { addListener: vi.fn() } };

      (
        globalThis as typeof globalThis & {
          defineBackground?: (fn: () => void) => () => void;
        }
      ).defineBackground = (fn) => fn;

      const bgMod = await import('../entrypoints/background');
      (bgMod.default as unknown as () => void)();
      // Let background startup initializeServiceWorkerState() finish before exercising reload/navigation events
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(onTabUpdatedListener).toBeTypeOf('function');
      expect(onCommittedListener).toBeTypeOf('function');

      // 3. Subframe (iframe, frameId = 1) navigation MUST NOT clear Tab 77's delivered record
      onCommittedListener!({
        tabId: 77,
        frameId: 1,
        url: 'https://ads.example.com/frame',
      });
      expect(await dispatchExpiredFocusWrapUp(pending, 77)).toBeUndefined();
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(1);

      // 4. Same-tab reload (tabs.onUpdated with status: 'loading') releases Tab 77 so new document GET_STATE re-opens WrapUpModal!
      onTabUpdatedListener!(77, { status: 'loading' });
      const afterReloadDelivery = await dispatchExpiredFocusWrapUp(pending, 77);
      expect(afterReloadDelivery?.tabId).toBe(77);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(2);

      // 5. Top-frame cross-page navigation (webNavigation.onCommitted with frameId: 0) also releases Tab 77
      onCommittedListener!({
        tabId: 77,
        frameId: 0,
        url: 'https://github.com/wxt-dev/wxt',
      });
      const afterNavDelivery = await dispatchExpiredFocusWrapUp(pending, 77);
      expect(afterNavDelivery?.tabId).toBe(77);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(3);

      // Direct exported clearDeliveredWrapUpTab(77) also clears cleanly
      clearDeliveredWrapUpTab(77);
      expect((await dispatchExpiredFocusWrapUp(pending, 77))?.tabId).toBe(77);
      expect(env.tabsApi.sendMessage).toHaveBeenCalledTimes(4);
    });

    it('[N-07] persists startup page retry count in chrome.storage.session across multiple MV3 Service Worker restarts and resets to 0 on next cold startup', async () => {
      const t0 = 1_700_000_000_000;

      // Attach chrome.storage.session (survives Service Worker module termination/re-import within the same browser session)
      let sessionStore: Record<string, unknown> = {};
      const sessionStorageArea = {
        get: vi.fn(async (keys?: string | string[] | null) => {
          if (!keys) return structuredClone(sessionStore);
          const list = Array.isArray(keys) ? keys : [keys];
          const picked: Record<string, unknown> = {};
          for (const k of list) {
            if (k in sessionStore) {
              picked[k] = structuredClone(sessionStore[k]);
            }
          }
          return picked;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            sessionStore[k] = structuredClone(v);
          }
        }),
      };
      (
        globalThis.chrome.storage as unknown as {
          session?: unknown;
        }
      ).session = sessionStorageArea;

      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });
      env.setActiveTabs([]);
      env.tabsApi.create.mockRejectedValue(
        new Error('Window still not ready across SW restarts'),
      );

      // Worker #1: initial cold startup fails (create call #1) + Retry #1 fails (create call #2, retryAttempts = 1)
      const bootW1 = await handleBrowserStartup(t0);
      expect(bootW1.openedStartupPage).toBe(false);
      expect(sessionStore[STARTUP_PAGE_RETRY_SESSION_KEY]).toBe(0);

      const retry1W1 = await retryPendingStartupPageIfNeeded(t0 + 200);
      expect(retry1W1.attempted).toBe(true);
      expect(retry1W1.retryAttempts).toBe(1);
      expect(sessionStore[STARTUP_PAGE_RETRY_SESSION_KEY]).toBe(1);

      // Simulate Service Worker #1 idle termination -> Worker #2 fresh module load!
      vi.resetModules();
      const worker2 = await import('../src/core/session-engine');
      const retry2W2 = await worker2.retryPendingStartupPageIfNeeded(t0 + 500);
      expect(retry2W2.attempted).toBe(true);
      expect(retry2W2.retryAttempts).toBe(2);
      expect(retry2W2.remainingRetries).toBe(1);
      expect(sessionStore[STARTUP_PAGE_RETRY_SESSION_KEY]).toBe(2);

      // Simulate Service Worker #2 idle termination -> Worker #3 fresh module load!
      vi.resetModules();
      const worker3 = await import('../src/core/session-engine');
      const retry3W3 = await worker3.retryPendingStartupPageIfNeeded(t0 + 800);
      expect(retry3W3.attempted).toBe(true);
      expect(retry3W3.retryAttempts).toBe(MAX_STARTUP_PAGE_RETRY_ATTEMPTS);
      expect(retry3W3.remainingRetries).toBe(0);
      expect(sessionStore[STARTUP_PAGE_RETRY_SESSION_KEY]).toBe(3);

      // Simulate Service Worker #3 idle termination -> Worker #4 fresh module load!
      // Total retry budget (3) was already exhausted across Workers #1..#3 -> Worker #4 MUST NOT attempt a 4th retry!
      vi.resetModules();
      const worker4 = await import('../src/core/session-engine');
      const overCapW4 = await worker4.retryPendingStartupPageIfNeeded(
        t0 + 1_200,
      );
      expect(overCapW4.attempted).toBe(false);
      expect(overCapW4.retryAttempts).toBe(MAX_STARTUP_PAGE_RETRY_ATTEMPTS);
      expect(overCapW4.remainingRetries).toBe(0);

      // Total chrome.tabs.create calls strictly bounded: 1 (initial boot) + 3 (retries across 4 Workers) = 4
      expect(env.tabsApi.create).toHaveBeenCalledTimes(
        1 + MAX_STARTUP_PAGE_RETRY_ATTEMPTS,
      );

      // Next real browser cold startup resets startupPageRetryCount in chrome.storage.session back to 0
      env.tabsApi.create.mockResolvedValueOnce(
        makeMockTab(
          601,
          'chrome-extension://test-ext-id/startup-prompt.html',
          true,
        ),
      );
      const nextColdBoot = await worker4.handleBrowserStartup(t0 + 60_000);
      expect(nextColdBoot.openedStartupPage).toBe(true);
      expect(sessionStore[STARTUP_PAGE_RETRY_SESSION_KEY]).toBe(0);
    });

    it('[Phase 8.6] treats macOS zero-normal-window reopen as a fresh browser startup (across SW restarts via storage.session & in-memory fallback) while ignoring focusing / leisure / off / popup windows', async () => {
      const t0 = 1_700_800_000_000;

      const sessionStore: Record<string, unknown> = {};
      (
        globalThis.chrome.storage as unknown as {
          session?: unknown;
        }
      ).session = {
        get: vi.fn(async (keys?: string | string[] | null) => {
          if (!keys) return structuredClone(sessionStore);
          const list = Array.isArray(keys) ? keys : [keys];
          const picked: Record<string, unknown> = {};
          for (const k of list) {
            if (k in sessionStore) picked[k] = structuredClone(sessionStore[k]);
          }
          return picked;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) {
            sessionStore[k] = structuredClone(v);
          }
        }),
      };

      // 1. Closing 1st window while another normal window remains -> hadZeroNormalWindows stays false
      env.setOpenWindows([{ id: 2, type: 'normal' }]);
      const stillOneWin = await handleWindowRemoved(1);
      expect(stillOneWin.hadZeroNormalWindows).toBe(false);

      const secondWinOpen = await handleWindowCreated(
        { type: 'normal' },
        t0 + 500,
      );
      expect(secondWinOpen.triggeredZeroWindowStartup).toBe(false);
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();

      // 2. Closing the LAST normal window on macOS (only a devtools/popup window or 0 windows left) -> persists hadZeroNormalWindows = true
      env.setOpenWindows([{ id: 99, type: 'devtools' }]);
      const zeroNormalRes = await handleWindowRemoved(2);
      expect(zeroNormalRes.hadZeroNormalWindows).toBe(true);
      expect(sessionStore[HAD_ZERO_NORMAL_WINDOWS_SESSION_KEY]).toBe(true);

      // Simulate MV3 Service Worker idle termination while 0 normal windows are open
      vi.resetModules();
      const reopenedWorker = await import('../src/core/session-engine');

      // Opening a non-normal popup window MUST NOT consume hadZeroNormalWindows or trigger startup prompt
      const popupWinRes = await reopenedWorker.handleWindowCreated(
        { type: 'popup' },
        t0 + 5_000,
      );
      expect(popupWinRes.triggeredZeroWindowStartup).toBe(false);
      expect(sessionStore[HAD_ZERO_NORMAL_WINDOWS_SESSION_KEY]).toBe(true);

      // Opening a new normal window from macOS Dock consumes hadZeroNormalWindows and sets pendingStartupPrompt = true!
      env.setOpenWindows([{ id: 3, type: 'normal' }]);
      env.setActiveTabs([]);
      const dockReopenRes = await reopenedWorker.handleWindowCreated(
        { type: 'normal' },
        t0 + 10_000,
      );
      expect(dockReopenRes.triggeredZeroWindowStartup).toBe(true);
      expect(sessionStore[HAD_ZERO_NORMAL_WINDOWS_SESSION_KEY]).toBe(false);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Subsequent Cmd+N normal window while browser already has windows does NOT re-trigger
      await reopenedWorker.dismissStartupPrompt(t0 + 11_000);
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();
      const cmdNRes = await reopenedWorker.handleWindowCreated(
        { type: 'normal' },
        t0 + 12_000,
      );
      expect(cmdNRes.triggeredZeroWindowStartup).toBe(false);
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();

      // 3. Focusing mode, Leisure mode, and startupPromptMode === 'off' MUST NOT mis-trigger pendingStartupPrompt on zero-window reopen
      await reopenedWorker.startFocus('专注写论文', 30, t0 + 20_000);
      env.setOpenWindows([]);
      await reopenedWorker.handleWindowRemoved(3);
      env.setOpenWindows([{ id: 4, type: 'normal' }]);
      const focusingReopen = await reopenedWorker.handleWindowCreated(
        { type: 'normal' },
        t0 + 25_000,
      );
      expect(focusingReopen.triggeredZeroWindowStartup).toBe(true);
      expect(focusingReopen.startupResult?.runtimeState.mode).toBe('focusing');
      expect(
        focusingReopen.startupResult?.runtimeState.pendingStartupPrompt,
      ).toBeUndefined();

      await reopenedWorker.startLeisure({ durationMin: 20 }, t0 + 30_000);
      env.setOpenWindows([]);
      await reopenedWorker.handleWindowRemoved(4);
      env.setOpenWindows([{ id: 5, type: 'normal' }]);
      const leisureReopen = await reopenedWorker.handleWindowCreated(
        { type: 'normal' },
        t0 + 35_000,
      );
      expect(leisureReopen.triggeredZeroWindowStartup).toBe(true);
      expect(leisureReopen.startupResult?.runtimeState.mode).toBe('leisure');
      expect(
        leisureReopen.startupResult?.runtimeState.pendingStartupPrompt,
      ).toBeUndefined();

      await reopenedWorker.endLeisure(t0 + 40_000);
      await updateUserSettings({
        preferences: { startupPromptMode: 'off' },
      });
      env.setOpenWindows([]);
      await reopenedWorker.handleWindowRemoved(5);
      env.setOpenWindows([{ id: 6, type: 'normal' }]);
      const offReopen = await reopenedWorker.handleWindowCreated(
        { type: 'normal' },
        t0 + 45_000,
      );
      expect(offReopen.triggeredZeroWindowStartup).toBe(true);
      expect(
        offReopen.startupResult?.runtimeState.pendingStartupPrompt,
      ).toBeUndefined();

      // 4. Fallback without chrome.storage.session also works cleanly in startup_page mode
      delete (
        globalThis.chrome.storage as unknown as {
          session?: unknown;
        }
      ).session;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });
      env.tabsApi.create.mockClear();
      env.setOpenWindows([]);
      await reopenedWorker.handleWindowRemoved(6);
      env.setOpenWindows([{ id: 7, type: 'normal' }]);
      const fallbackStartupPageReopen = await reopenedWorker.handleWindowCreated(
        undefined,
        t0 + 50_000,
      );
      expect(fallbackStartupPageReopen.triggeredZeroWindowStartup).toBe(true);
      expect(
        fallbackStartupPageReopen.startupResult?.openedStartupPage,
      ).toBe(true);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
    });

    it('[M2-01 Background] dispatches history_state_updated route notifications across idle, leisure, and focusing modes for top-frame http(s) tabs while ignoring subframes', async () => {
      let onHistoryStateUpdatedListener:
        | ((details: { tabId: number; frameId: number; url: string }) => void)
        | undefined;

      const chromeMock = globalThis.chrome as unknown as {
        tabs: Record<string, unknown>;
        webNavigation: Record<string, unknown>;
        runtime: Record<string, unknown>;
        alarms: Record<string, unknown>;
        commands: Record<string, unknown>;
      };
      chromeMock.tabs.onUpdated = { addListener: vi.fn() };
      chromeMock.tabs.onRemoved = { addListener: vi.fn() };
      chromeMock.tabs.onCreated = { addListener: vi.fn() };
      chromeMock.tabs.onActivated = { addListener: vi.fn() };
      chromeMock.webNavigation = {
        onCommitted: { addListener: vi.fn() },
        onHistoryStateUpdated: {
          addListener: vi.fn(
            (
              fn: (details: {
                tabId: number;
                frameId: number;
                url: string;
              }) => void,
            ) => {
              onHistoryStateUpdatedListener = fn;
            },
          ),
        },
      };
      chromeMock.runtime.onInstalled = { addListener: vi.fn() };
      chromeMock.runtime.onStartup = { addListener: vi.fn() };
      chromeMock.runtime.onMessage = { addListener: vi.fn() };
      chromeMock.alarms.onAlarm = { addListener: vi.fn() };
      chromeMock.commands = { onCommand: { addListener: vi.fn() } };

      (
        globalThis as typeof globalThis & {
          defineBackground?: (fn: () => void) => () => void;
        }
      ).defineBackground = (fn) => fn;

      const bgMod = await import('../entrypoints/background');
      (bgMod.default as unknown as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(onHistoryStateUpdatedListener).toBeTypeOf('function');
      env.tabsApi.sendMessage.mockClear();

      // 1. idle mode: notifies tab on SPA transition into /login AND out of /login
      expect((await getRuntimeState()).mode).toBe('idle');
      onHistoryStateUpdatedListener!({
        tabId: 51,
        frameId: 0,
        url: 'https://github.com/login',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(51, {
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://github.com/login',
        },
      });

      // Subframe (frameId !== 0) is strictly ignored
      env.tabsApi.sendMessage.mockClear();
      onHistoryStateUpdatedListener!({
        tabId: 51,
        frameId: 1,
        url: 'https://github.com/explore',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.tabsApi.sendMessage).not.toHaveBeenCalled();

      // 2. leisure mode: also notifies tab on SPA history state updates
      await startLeisure(20);
      env.tabsApi.sendMessage.mockClear();
      onHistoryStateUpdatedListener!({
        tabId: 51,
        frameId: 0,
        url: 'https://github.com/explore',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(51, {
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://github.com/explore',
        },
      });

      // 3. focusing mode: continues to notify tab as well
      await startFocus('看 WXT 源码', 25);
      env.tabsApi.sendMessage.mockClear();
      onHistoryStateUpdatedListener!({
        tabId: 51,
        frameId: 0,
        url: 'https://github.com/wxt-dev/wxt',
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(env.tabsApi.sendMessage).toHaveBeenCalledWith(51, {
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://github.com/wxt-dev/wxt',
        },
      });
    });

    it('[M2-02] suppresses startup prompt on popup / non-normal windows while preserving pendingStartupPrompt for the next normal window and keeping high-risk idle gate intact', async () => {
      const t0 = 1_701_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'first_web_page' },
      });
      env.setActiveTabs([]);
      await handleBrowserStartup(t0);
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Direct engine test: isNormalWindow === false
      const popupEngineCheck = await checkIdleHighRisk(
        'https://www.bilibili.com/video/BV1popup',
        { isNormalWindow: false, now: t0 + 1_000 },
      );
      expect(popupEngineCheck.shouldPromptStartup).toBe(false);
      expect(popupEngineCheck.shouldPromptIntent).toBe(true);
      expect(popupEngineCheck.matchedDomain).toBe('bilibili.com');
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Full Background CHECK_IDLE_HIGH_RISK handler verification via chrome.windows.get
      const bgMod = await import('../entrypoints/background');
      env.setOpenWindows([
        { id: 1, type: 'normal' },
        { id: 20, type: 'popup' },
        { id: 21, type: 'app' },
        { id: 22, type: 'panel' },
        { id: 23, type: 'devtools' },
      ]);

      for (const nonNormalWinId of [20, 21, 22, 23]) {
        const res = (await bgMod.dispatchBackgroundRequest(
          {
            type: 'CHECK_IDLE_HIGH_RISK',
            payload: { url: 'https://developer.mozilla.org/en-US/docs/Web' },
          },
          {
            tab: makeMockTab(
              200 + nonNormalWinId,
              'https://developer.mozilla.org/en-US/docs/Web',
              true,
            ) && {
              ...makeMockTab(
                200 + nonNormalWinId,
                'https://developer.mozilla.org/en-US/docs/Web',
                true,
              ),
              windowId: nonNormalWinId,
            },
          } as chrome.runtime.MessageSender,
        )) as {
          shouldPromptIntent: boolean;
          shouldPromptStartup?: boolean;
          matchedDomain?: string;
        };

        expect(res.shouldPromptStartup).toBeUndefined();
        expect(res.shouldPromptIntent).toBe(false);
        expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);
      }

      // High-risk domain opened inside a popup window STILL triggers high-risk idle gate, NOT startup card
      const popupHighRiskRes = (await bgMod.dispatchBackgroundRequest(
        {
          type: 'CHECK_IDLE_HIGH_RISK',
          payload: { url: 'https://www.youtube.com/watch?v=demo' },
        },
        {
          tab: {
            ...makeMockTab(299, 'https://www.youtube.com/watch?v=demo', true),
            windowId: 20,
          },
        } as chrome.runtime.MessageSender,
      )) as {
        shouldPromptIntent: boolean;
        shouldPromptStartup?: boolean;
        matchedDomain?: string;
      };
      expect(popupHighRiskRes.shouldPromptStartup).toBeUndefined();
      expect(popupHighRiskRes.shouldPromptIntent).toBe(true);
      expect(popupHighRiskRes.matchedDomain).toBe('youtube.com');
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Next ordinary web page in a NORMAL window (id: 1, type: 'normal') receives shouldPromptStartup: true!
      const normalWinRes = (await bgMod.dispatchBackgroundRequest(
        {
          type: 'CHECK_IDLE_HIGH_RISK',
          payload: { url: 'https://developer.mozilla.org/en-US/docs/Web' },
        },
        {
          tab: {
            ...makeMockTab(
              101,
              'https://developer.mozilla.org/en-US/docs/Web',
              true,
            ),
            windowId: 1,
          },
        } as chrome.runtime.MessageSender,
      )) as {
        shouldPromptIntent: boolean;
        shouldPromptStartup?: boolean;
      };
      expect(normalWinRes.shouldPromptStartup).toBe(true);
    });

    it('[M2-07] ignores popup / non-normal windows for startup page retry budget and coalesces rapid windowCreated + tabCreated + tabActivated bursts on the same normal window within 300ms', async () => {
      const t0 = 1_702_000_000_000;
      await updateUserSettings({
        preferences: { startupPromptMode: 'startup_page' },
      });

      env.setOpenWindows([
        { id: 10, type: 'normal' },
        { id: 11, type: 'normal' },
        { id: 30, type: 'popup' },
        { id: 31, type: 'devtools' },
      ]);
      env.setActiveTabs([]);
      env.tabsApi.create.mockRejectedValue(
        new Error('Window still initializing'),
      );

      // Cold startup fails initial create (retryAttempts = 0, needsRetry = true)
      const boot = await handleBrowserStartup(t0);
      expect(boot.openedStartupPage).toBe(false);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
      env.tabsApi.create.mockClear();

      // 1. Popup / non-normal windows firing windowCreated, tabCreated, or tabActivated MUST NOT consume retry budget!
      const popupWinCreated = await handleWindowCreated(
        { id: 30, type: 'popup' },
        t0 + 50,
      );
      expect(popupWinCreated.triggeredZeroWindowStartup).toBe(false);
      expect(popupWinCreated.retryResult).toBeUndefined();

      const popupTabRetry = await retryPendingStartupPageIfNeeded(t0 + 60, {
        windowId: 30,
      });
      expect(popupTabRetry.attempted).toBe(false);
      expect(popupTabRetry.retryAttempts).toBe(0);
      expect(popupTabRetry.remainingRetries).toBe(
        MAX_STARTUP_PAGE_RETRY_ATTEMPTS,
      );

      const devtoolsTabRetry = await retryPendingStartupPageIfNeeded(t0 + 70, {
        windowId: 31,
        windowType: 'devtools',
      });
      expect(devtoolsTabRetry.attempted).toBe(false);
      expect(devtoolsTabRetry.retryAttempts).toBe(0);
      expect(env.tabsApi.create).not.toHaveBeenCalled();

      // 2. Rapid burst on SAME normal window (id: 10) within < 300ms: windowCreated + tabCreated + tabActivated -> consumes ONLY 1 retry attempt!
      const burstWinCreated = await handleWindowCreated(
        { id: 10, type: 'normal' },
        t0 + 100,
      );
      expect(burstWinCreated.retryResult?.attempted).toBe(true);
      expect(burstWinCreated.retryResult?.retryAttempts).toBe(1);

      const burstTabCreated = await retryPendingStartupPageIfNeeded(t0 + 120, {
        windowId: 10,
        windowType: 'normal',
      });
      expect(burstTabCreated.attempted).toBe(false);
      expect(burstTabCreated.retryAttempts).toBe(1);

      const burstTabActivated = await retryPendingStartupPageIfNeeded(
        t0 + 150,
        {
          windowId: 10,
          windowType: 'normal',
        },
      );
      expect(burstTabActivated.attempted).toBe(false);
      expect(burstTabActivated.retryAttempts).toBe(1);
      expect(burstTabActivated.remainingRetries).toBe(2);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);

      // 3. Another normal window (id: 11) within the same 300ms window is NOT blocked by window 10's dedup
      const otherNormalWin = await retryPendingStartupPageIfNeeded(t0 + 200, {
        windowId: 11,
      });
      expect(otherNormalWin.attempted).toBe(true);
      expect(otherNormalWin.retryAttempts).toBe(2);
      expect(env.tabsApi.create).toHaveBeenCalledTimes(2);

      // 4. After >= 300ms (STARTUP_PAGE_RETRY_COALESCE_MS), window 10 can use the remaining 3rd retry and succeed
      env.tabsApi.create.mockResolvedValueOnce(
        makeMockTab(
          801,
          'chrome-extension://test-ext-id/startup-prompt.html',
          true,
        ),
      );
      const afterCoalesceWindow = await retryPendingStartupPageIfNeeded(
        t0 + 100 + STARTUP_PAGE_RETRY_COALESCE_MS + 10,
        { windowId: 10, windowType: 'normal' },
      );
      expect(afterCoalesceWindow.attempted).toBe(true);
      expect(afterCoalesceWindow.openedStartupPage).toBe(true);
      expect(afterCoalesceWindow.retryAttempts).toBe(3);

      // 5. Real Background listeners (windows.onCreated + tabs.onCreated + tabs.onActivated):
      //    popup window events are completely ignored, and normal window simultaneous burst consumes only 1 retry
      env.tabsApi.create.mockReset();
      env.tabsApi.create.mockRejectedValue(new Error('No window ready yet'));
      env.setActiveTabs([]);

      let onWinCreated:
        | ((win: { id?: number; type?: 'normal' | 'popup' }) => void)
        | undefined;
      let onTabCreated: ((tab: { id?: number; windowId?: number }) => void) | undefined;
      let onTabActivated:
        | ((info: { tabId: number; windowId: number }) => void)
        | undefined;

      const chromeMock = globalThis.chrome as unknown as {
        windows: Record<string, unknown>;
        tabs: Record<string, unknown>;
        webNavigation: Record<string, unknown>;
        runtime: Record<string, unknown>;
        alarms: Record<string, unknown>;
        commands: Record<string, unknown>;
      };
      chromeMock.windows.onRemoved = { addListener: vi.fn() };
      chromeMock.windows.onCreated = {
        addListener: vi.fn(
          (fn: (win: { id?: number; type?: 'normal' | 'popup' }) => void) => {
            onWinCreated = fn;
          },
        ),
      };
      chromeMock.tabs.onCreated = {
        addListener: vi.fn(
          (fn: (tab: { id?: number; windowId?: number }) => void) => {
            onTabCreated = fn;
          },
        ),
      };
      chromeMock.tabs.onActivated = {
        addListener: vi.fn(
          (fn: (info: { tabId: number; windowId: number }) => void) => {
            onTabActivated = fn;
          },
        ),
      };
      chromeMock.tabs.onUpdated = { addListener: vi.fn() };
      chromeMock.tabs.onRemoved = { addListener: vi.fn() };
      chromeMock.webNavigation = {
        onCommitted: { addListener: vi.fn() },
        onHistoryStateUpdated: { addListener: vi.fn() },
      };
      chromeMock.runtime.onInstalled = { addListener: vi.fn() };
      chromeMock.runtime.onStartup = { addListener: vi.fn() };
      chromeMock.runtime.onMessage = { addListener: vi.fn() };
      chromeMock.alarms.onAlarm = { addListener: vi.fn() };
      chromeMock.commands = { onCommand: { addListener: vi.fn() } };

      (
        globalThis as typeof globalThis & {
          defineBackground?: (fn: () => void) => () => void;
        }
      ).defineBackground = (fn) => fn;

      const bgMod = await import('../entrypoints/background');
      (bgMod.default as unknown as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 10));

      await handleBrowserStartup(Date.now());
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
      env.tabsApi.create.mockClear();

      // Popup window (id: 30) triggers all 3 listeners -> ZERO tabs.create attempts
      onWinCreated!({ id: 30, type: 'popup' });
      onTabCreated!({ id: 901, windowId: 30 });
      onTabActivated!({ tabId: 901, windowId: 30 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(env.tabsApi.create).not.toHaveBeenCalled();

      // Normal window (id: 10) triggers all 3 listeners simultaneously -> coalesced into ONLY 1 tabs.create attempt!
      onWinCreated!({ id: 10, type: 'normal' });
      onTabCreated!({ id: 902, windowId: 10 });
      onTabActivated!({ tabId: 902, windowId: 10 });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(env.tabsApi.create).toHaveBeenCalledTimes(1);
    });

    it('[M2-03] keeps package.json and wxt.config.ts manifest version unified at 1.1.0 from a single source of truth', async () => {
      const pkg = (await import('../package.json')).default;
      const wxtConfig = (await import('../wxt.config')).default;
      const manifestObj =
        typeof wxtConfig.manifest === 'function'
          ? wxtConfig.manifest({
              browser: 'chrome',
              manifestVersion: 3,
              mode: 'production',
              command: 'build',
            })
          : wxtConfig.manifest;

      expect(pkg.version).toBe('1.1.0');
      expect((manifestObj as { version?: string })?.version).toBe(pkg.version);
      expect((manifestObj as { version?: string })?.version).toBe('1.1.0');
    });
  });
});
