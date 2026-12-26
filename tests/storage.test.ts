import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HIGH_RISK_DOMAINS,
  DEFAULT_PREFERENCES,
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
  STORAGE_KEYS,
} from '../src/constants/defaults';
import {
  appendSessionLog,
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  onRuntimeStateChanged,
  onSessionLogsChanged,
  onUserSettingsChanged,
  resetRuntimeState,
  resetUserSettings,
  setRuntimeState,
  updateRuntimeState,
  updateUserSettings,
} from '../src/core/storage';
import type { RuntimeState, SessionLog } from '../src/types/state';

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

function installMockChromeStorage() {
  let store: Record<string, unknown> = {};
  const listeners = new Set<StorageChangeListener>();

  const emitChanges = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName = 'local',
  ) => {
    for (const listener of listeners) {
      listener(changes, areaName);
    }
  };

  const local = {
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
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
    }),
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
      emitChanges(changes, 'local');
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
        emitChanges(changes, 'local');
      }
    }),
    clear: vi.fn(async () => {
      store = {};
    }),
  };

  const onChanged = {
    addListener: vi.fn((fn: StorageChangeListener) => {
      listeners.add(fn);
    }),
    removeListener: vi.fn((fn: StorageChangeListener) => {
      listeners.delete(fn);
    }),
    hasListener: vi.fn((fn: StorageChangeListener) => listeners.has(fn)),
  };

  vi.stubGlobal('chrome', {
    storage: {
      local,
      onChanged,
    },
  });

  return {
    local,
    onChanged,
    emitChanges,
    setRaw(key: string, value: unknown) {
      store[key] = value;
    },
    getRaw(key: string) {
      return store[key];
    },
  };
}

describe('chrome.storage.local typed storage wrapper', () => {
  let mockStorage: ReturnType<typeof installMockChromeStorage>;

  beforeEach(() => {
    mockStorage = installMockChromeStorage();
  });

  describe('UserSettings default reading & deep merge', () => {
    it('returns full default settings when storage is empty and isolates references', async () => {
      const settings = await getUserSettings();

      expect(settings).toEqual(DEFAULT_USER_SETTINGS);
      expect(settings.api.mode).toBe('byok');
      expect(settings.preferences).toEqual({
        gracePeriodSec: 45,
        feedRecheckSec: 60,
        softNudgeSec: 30,
        snoozeSec: 120,
        enableWrapUp: true,
        pillCorner: 'bottom-right',
        startupPromptMode: 'first_web_page',
      });
      expect(settings.highRiskDomains.map((r) => r.domain)).toEqual([
        'bilibili.com',
        'youtube.com',
        'x.com',
        'twitter.com',
        'xiaohongshu.com',
        'taobao.com',
        'jd.com',
        'zhihu.com',
        'weibo.com',
        'douyin.com',
      ]);
      expect(
        settings.highRiskDomains.find((r) => r.domain === 'douyin.com')
          ?.homePolicy,
      ).toBe('immersive_feed');
      expect(
        settings.highRiskDomains
          .filter((r) => r.domain !== 'douyin.com')
          .every((r) => r.homePolicy === 'searchable_portal'),
      ).toBe(true);

      // Mutating returned copy must not pollute DEFAULT_USER_SETTINGS or subsequent reads
      settings.highRiskDomains[0]?.feedPaths.push('/mutated');
      settings.presetIntents.push('临时篡改');

      const secondRead = await getUserSettings();
      expect(secondRead.highRiskDomains[0]?.feedPaths).toEqual(
        DEFAULT_HIGH_RISK_DOMAINS[0]?.feedPaths,
      );
      expect(secondRead.presetIntents).toEqual(DEFAULT_USER_SETTINGS.presetIntents);
    });

    it('deep-merges partial stored settings with defaults without losing sibling fields', async () => {
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        api: {
          apiKey: 'sk-live-secret',
        },
        preferences: {
          gracePeriodSec: 90,
          enableWrapUp: false,
        },
      });

      const merged = await getUserSettings();

      expect(merged.api).toEqual({
        mode: 'byok',
        baseUrl: DEFAULT_USER_SETTINGS.api.baseUrl,
        apiKey: 'sk-live-secret',
        model: DEFAULT_USER_SETTINGS.api.model,
      });
      expect(merged.preferences).toEqual({
        ...DEFAULT_PREFERENCES,
        gracePeriodSec: 90,
        enableWrapUp: false,
      });
      expect(merged.highRiskDomains).toEqual(DEFAULT_HIGH_RISK_DOMAINS);
      expect(merged.presetIntents).toEqual(DEFAULT_USER_SETTINGS.presetIntents);
    });

    it('updates nested fields incrementally and preserves explicit empty arrays', async () => {
      await updateUserSettings({
        api: {
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-deepseek',
        },
      });

      const afterSecondPatch = await updateUserSettings({
        api: {
          model: 'deepseek-chat',
        },
        preferences: {
          softNudgeSec: 20,
        },
        presetIntents: [],
      });

      expect(afterSecondPatch.api).toEqual({
        mode: 'byok',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-deepseek',
        model: 'deepseek-chat',
      });
      expect(afterSecondPatch.preferences.softNudgeSec).toBe(20);
      expect(afterSecondPatch.preferences.feedRecheckSec).toBe(60);
      expect(afterSecondPatch.presetIntents).toEqual([]);

      const reset = await resetUserSettings();
      expect(reset).toEqual(DEFAULT_USER_SETTINGS);
    });

    it('falls back safely when stored settings payload is corrupted', async () => {
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, 'corrupted-payload');

      const settings = await getUserSettings();
      expect(settings).toEqual(DEFAULT_USER_SETTINGS);
    });

    it('persists valid pillCorner values and safely falls back to bottom-right on missing or invalid values', async () => {
      // Legacy stored settings without pillCorner field -> defaults to 'bottom-right'
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        preferences: {
          gracePeriodSec: 45,
        },
      });
      expect((await getUserSettings()).preferences.pillCorner).toBe(
        'bottom-right',
      );

      // Persist each valid corner and preserve across sibling preference updates
      for (const corner of [
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
      ] as const) {
        const updated = await updateUserSettings({
          preferences: { pillCorner: corner },
        });
        expect(updated.preferences.pillCorner).toBe(corner);
        expect((await getUserSettings()).preferences.pillCorner).toBe(corner);
      }

      await updateUserSettings({ preferences: { pillCorner: 'top-left' } });
      const afterSiblingPatch = await updateUserSettings({
        preferences: { softNudgeSec: 25 },
      });
      expect(afterSiblingPatch.preferences.pillCorner).toBe('top-left');

      // Corrupted pillCorner in raw storage falls back to 'bottom-right'
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        preferences: {
          pillCorner: 'center-floating-invalid',
        },
      });
      expect((await getUserSettings()).preferences.pillCorner).toBe(
        'bottom-right',
      );
    });

    it('serializes concurrent updateUserSettings calls without lost updates', async () => {
      await Promise.all([
        updateUserSettings({ api: { apiKey: 'sk-concurrent-key' } }),
        updateUserSettings({ preferences: { snoozeSec: 180 } }),
        updateUserSettings((prev) => ({
          customPrivacyRules: [...prev.customPrivacyRules, 'internal.corp'],
        })),
      ]);

      const finalSettings = await getUserSettings();
      expect(finalSettings.api.apiKey).toBe('sk-concurrent-key');
      expect(finalSettings.preferences.snoozeSec).toBe(180);
      expect(finalSettings.customPrivacyRules).toEqual(['internal.corp']);
    });

    it('persists startupPromptMode 3-mode transitions and safely backfills legacy highRiskDomains homePolicy', async () => {
      // Legacy storage without startupPromptMode or homePolicy fields
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        highRiskDomains: [
          { domain: 'bilibili.com', feedPaths: ['/', '/v/popular'] },
          { domain: 'douyin.com', feedPaths: ['/', '/discover'] },
          { domain: 'reddit.com', feedPaths: ['/'] },
        ],
        preferences: {
          gracePeriodSec: 45,
        },
      });

      const migrated = await getUserSettings();
      expect(migrated.preferences.startupPromptMode).toBe('first_web_page');
      expect(migrated.highRiskDomains).toEqual([
        {
          domain: 'bilibili.com',
          feedPaths: ['/', '/v/popular'],
          homePolicy: 'searchable_portal',
        },
        {
          domain: 'douyin.com',
          feedPaths: ['/', '/discover'],
          homePolicy: 'immersive_feed',
        },
        {
          domain: 'reddit.com',
          feedPaths: ['/'],
          homePolicy: 'searchable_portal',
        },
      ]);

      // Persist all 3 valid startupPromptMode values and preserve across sibling patches
      for (const mode of ['off', 'first_web_page', 'startup_page'] as const) {
        const updated = await updateUserSettings({
          preferences: { startupPromptMode: mode },
        });
        expect(updated.preferences.startupPromptMode).toBe(mode);
        expect((await getUserSettings()).preferences.startupPromptMode).toBe(
          mode,
        );
      }

      const afterSiblingPatch = await updateUserSettings({
        preferences: { feedRecheckSec: 75 },
      });
      expect(afterSiblingPatch.preferences.startupPromptMode).toBe(
        'startup_page',
      );

      // Explicit per-site homePolicy overrides (e.g. toggling douyin to searchable_portal and bilibili to immersive_feed)
      const toggled = await updateUserSettings({
        highRiskDomains: [
          {
            domain: 'bilibili.com',
            feedPaths: ['/'],
            homePolicy: 'immersive_feed',
          },
          {
            domain: 'douyin.com',
            feedPaths: ['/'],
            homePolicy: 'searchable_portal',
          },
        ],
      });
      expect(toggled.highRiskDomains[0]?.homePolicy).toBe('immersive_feed');
      expect(toggled.highRiskDomains[1]?.homePolicy).toBe('searchable_portal');

      // Invalid startupPromptMode falls back to 'first_web_page'
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        preferences: {
          startupPromptMode: 'invalid-mode',
        },
      });
      expect((await getUserSettings()).preferences.startupPromptMode).toBe(
        'first_web_page',
      );
    });
  });

  describe('RuntimeState read, write, and atomic update', () => {
    it('returns idle mode when storage is empty', async () => {
      const state = await getRuntimeState();
      expect(state).toEqual(DEFAULT_RUNTIME_STATE);
      expect(state.mode).toBe('idle');
      expect(state.session).toBeUndefined();
    });

    it('persists and reads focusing SessionState and leisure mode accurately', async () => {
      const focusingState: RuntimeState = {
        mode: 'focusing',
        session: {
          id: 'sess-001',
          intent: '查电路仿真报错',
          startedAt: 1_700_000_000_000,
          endAt: 1_700_001_800_000,
          consecutiveOffTrackCount: 1,
          nudgeCount: 2,
          lastOnTrackTabId: 42,
          tabLastOnTrackUrl: {
            42: 'https://www.bilibili.com/video/BV1tutorial',
          },
          passedUrlCache: {
            'https://www.bilibili.com/video/BV1tutorial': {
              status: 'on_track',
              reason: '电路仿真收敛报错教程',
              judgedAt: 1_700_000_010_000,
            },
          },
          whitelistUrls: ['https://example.com/ltspice-doc'],
          snoozedTabs: {
            99: 1_700_000_120_000,
          },
          onTrackRefs: [
            {
              title: 'LTspice Timestep Too Small 解决方法',
              url: 'https://example.com/ltspice-doc',
              visitedAt: 1_700_000_005_000,
            },
          ],
        },
      };

      await setRuntimeState(focusingState);
      const loaded = await getRuntimeState();
      expect(loaded).toEqual(focusingState);

      await Promise.all([
        updateRuntimeState((prev) => ({
          ...prev,
          session: prev.session
            ? { ...prev.session, nudgeCount: prev.session.nudgeCount + 1 }
            : undefined,
        })),
        updateRuntimeState((prev) => ({
          ...prev,
          session: prev.session
            ? {
                ...prev.session,
                whitelistUrls: [...prev.session.whitelistUrls, 'https://github.com/org/repo'],
              }
            : undefined,
        })),
      ]);

      const updated = await getRuntimeState();
      expect(updated.session?.nudgeCount).toBe(3);
      expect(updated.session?.whitelistUrls).toEqual([
        'https://example.com/ltspice-doc',
        'https://github.com/org/repo',
      ]);

      const leisure = await setRuntimeState({
        mode: 'leisure',
        leisureEndAt: 1_700_000_900_000,
      });
      expect(leisure).toEqual({
        mode: 'leisure',
        leisureEndAt: 1_700_000_900_000,
      });

      const reset = await resetRuntimeState();
      expect(reset).toEqual({ mode: 'idle' });
    });

    it('persists pendingStartupPrompt in idle mode, clears it cleanly, and isolates portalRefreshCountByUrl', async () => {
      const idleWithPrompt = await updateRuntimeState((prev) => ({
        ...prev,
        pendingStartupPrompt: true,
      }));
      expect(idleWithPrompt).toEqual({
        mode: 'idle',
        pendingStartupPrompt: true,
      });
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);

      // Clearing pendingStartupPrompt via false/deletion returns clean { mode: 'idle' }
      const dismissed = await updateRuntimeState((prev) => ({
        ...prev,
        pendingStartupPrompt: false,
      }));
      expect(dismissed).toEqual({ mode: 'idle' });
      expect(dismissed.pendingStartupPrompt).toBeUndefined();

      // Transitioning to focusing drops any stale pendingStartupPrompt and persists portalRefreshCountByUrl
      await setRuntimeState({
        mode: 'idle',
        pendingStartupPrompt: true,
      });
      const focusingWithRefresh = await setRuntimeState({
        mode: 'focusing',
        pendingStartupPrompt: true,
        session: {
          id: 'sess-portal',
          intent: '查教程',
          startedAt: 1_700_000_000_000,
          consecutiveOffTrackCount: 0,
          nudgeCount: 1,
          tabLastOnTrackUrl: {},
          passedUrlCache: {},
          whitelistUrls: [],
          snoozedTabs: {},
          portalRefreshCountByUrl: {
            'https://www.bilibili.com/': 1,
          },
          onTrackRefs: [],
        },
      });
      expect(focusingWithRefresh.pendingStartupPrompt).toBeUndefined();
      expect(
        focusingWithRefresh.session?.portalRefreshCountByUrl,
      ).toEqual({
        'https://www.bilibili.com/': 1,
      });
    });
  });

  describe('SessionLog persistence & storage change listeners', () => {
    it('prepends session logs and enforces maximum history cap', async () => {
      const makeLog = (index: number): SessionLog => ({
        id: `log-${index}`,
        intent: `意图 ${index}`,
        startedAt: 1_000 * index,
        endedAt: 1_000 * index + 600_000,
        durationMin: 10,
        takeaway: `结论 ${index}`,
        refs: [{ title: `文档 ${index}`, url: `https://example.com/${index}` }],
        nudgeCount: 0,
      });

      await appendSessionLog(makeLog(1), 2);
      await appendSessionLog(makeLog(2), 2);
      await appendSessionLog(makeLog(3), 2);

      const logs = await getSessionLogs();
      expect(logs.map((l) => l.id)).toEqual(['log-3', 'log-2']);
    });

    it('notifies typed listeners on local changes and supports unsubscribing', async () => {
      const settingsEvents: string[] = [];
      const runtimeEvents: string[] = [];
      const logEvents: number[] = [];

      const unsubSettings = onUserSettingsChanged((next) => {
        settingsEvents.push(next.api.model);
      });
      const unsubRuntime = onRuntimeStateChanged((next) => {
        runtimeEvents.push(next.mode);
      });
      const unsubLogs = onSessionLogsChanged((next) => {
        logEvents.push(next.length);
      });

      // Ignore non-local storage areas
      mockStorage.emitChanges(
        {
          [STORAGE_KEYS.RUNTIME_STATE]: {
            oldValue: { mode: 'idle' },
            newValue: { mode: 'leisure' },
          },
        },
        'sync',
      );
      expect(runtimeEvents).toEqual([]);

      await updateUserSettings({ api: { model: 'gemini-2.5-flash' } });
      await setRuntimeState({ mode: 'leisure', leisureEndAt: 1_700_000_000_000 });
      await appendSessionLog({
        id: 'log-a',
        intent: '测试监听',
        startedAt: 100,
        endedAt: 200,
        durationMin: 1,
        takeaway: '完成',
        refs: [],
        nudgeCount: 0,
      });

      expect(settingsEvents).toEqual(['gemini-2.5-flash']);
      expect(runtimeEvents).toEqual(['leisure']);
      expect(logEvents).toEqual([1]);

      unsubSettings();
      unsubRuntime();
      unsubLogs();

      await updateUserSettings({ api: { model: 'gpt-4.1-mini' } });
      await resetRuntimeState();

      expect(settingsEvents).toEqual(['gemini-2.5-flash']);
      expect(runtimeEvents).toEqual(['leisure']);
    });
  });
});
