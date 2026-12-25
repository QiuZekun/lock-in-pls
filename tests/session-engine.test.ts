import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALARM_NAMES,
  cancelFocus,
  checkIdleHighRisk,
  completeFocus,
  endLeisure,
  getStateSnapshot,
  handleSessionAlarm,
  reconcileExpiredState,
  startFocus,
  startLeisure,
  switchIntent,
  testApiConnection,
} from '../src/core/session-engine';
import {
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  updateRuntimeState,
  updateUserSettings,
} from '../src/core/storage';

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

  vi.stubGlobal('chrome', {
    storage: { local, onChanged },
    alarms: alarmsApi,
    action: actionApi,
  });

  return {
    alarms,
    alarmsApi,
    actionApi,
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

    it('reconciles expired timed focus session when GET_STATE (getStateSnapshot) is called after SW sleep', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('限时 15 分钟阅读论文', 15, t0);

      const { snapshot, expired } = await getStateSnapshot(t0 + 16 * 60_000);
      expect(expired).toBe(true);
      expect(snapshot.runtimeState).toEqual({ mode: 'idle' });
      expect(env.alarms.size).toBe(0);
    });

    it('supports ending leisure early via endLeisure', async () => {
      const t0 = 1_700_000_000_000;
      await startLeisure(30, t0);
      const ended = await endLeisure(t0 + 5 * 60_000);
      expect(ended).toEqual({ mode: 'idle' });
      expect(env.alarms.size).toBe(0);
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
});
