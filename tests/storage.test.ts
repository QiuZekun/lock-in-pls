import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HIGH_RISK_DOMAINS,
  DEFAULT_PREFERENCES,
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
  MAX_PENDING_WRAP_UP_QUEUE,
  STORAGE_KEYS,
} from '../src/constants/defaults';
import {
  appendSessionLog,
  appendSessionLogIfAbsent,
  getPendingKeyLockCount,
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  normalizeRuntimeState,
  normalizeUserSettings,
  onRuntimeStateChanged,
  onSessionLogsChanged,
  onUserSettingsChanged,
  resetRuntimeState,
  resetUserSettings,
  setRuntimeState,
  setSessionLogs,
  setUserSettings,
  updateRuntimeState,
  updateUserSettings,
  withKeyLock,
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
        pillVisibilityMode: 'always_on',
        pillCollapsed: false,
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

    it('[Phase 8] backfills pillVisibilityMode & pillCollapsed defaults for legacy storage, validates updates, and falls back on invalid values', async () => {
      // 1. Legacy v1.0 stored settings missing pillVisibilityMode & pillCollapsed
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        api: { apiKey: 'sk-v1-legacy' },
        preferences: {
          gracePeriodSec: 50,
          pillCorner: 'top-left',
        },
      });

      const migrated = await getUserSettings();
      expect(migrated.preferences.pillVisibilityMode).toBe('always_on');
      expect(migrated.preferences.pillCollapsed).toBe(false);
      expect(migrated.preferences.pillCorner).toBe('top-left');
      expect(migrated.preferences.gracePeriodSec).toBe(50);

      // Pure normalizeUserSettings() handles missing/corrupted payloads identically
      expect(normalizeUserSettings(undefined).preferences).toEqual(
        DEFAULT_PREFERENCES,
      );
      expect(
        normalizeUserSettings({
          preferences: {
            pillVisibilityMode: 'invalid_mode',
            pillCollapsed: 'not-a-boolean',
          },
        }).preferences,
      ).toEqual(DEFAULT_PREFERENCES);

      // 2. Persist valid pillVisibilityMode and pillCollapsed transitions and preserve across sibling patches
      const switched = await updateUserSettings({
        preferences: {
          pillVisibilityMode: 'focus_only',
          pillCollapsed: true,
        },
      });
      expect(switched.preferences.pillVisibilityMode).toBe('focus_only');
      expect(switched.preferences.pillCollapsed).toBe(true);

      const afterSiblingUpdate = await updateUserSettings({
        preferences: { softNudgeSec: 25 },
      });
      expect(afterSiblingUpdate.preferences.pillVisibilityMode).toBe(
        'focus_only',
      );
      expect(afterSiblingUpdate.preferences.pillCollapsed).toBe(true);
      expect(afterSiblingUpdate.preferences.softNudgeSec).toBe(25);

      // 3. Invalid raw storage values safely fall back to 'always_on' and false
      mockStorage.setRaw(STORAGE_KEYS.USER_SETTINGS, {
        preferences: {
          pillVisibilityMode: 'hover_only_invalid',
          pillCollapsed: 1,
        },
      });
      const recovered = await getUserSettings();
      expect(recovered.preferences.pillVisibilityMode).toBe('always_on');
      expect(recovered.preferences.pillCollapsed).toBe(false);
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

    it('[QA-02 / QA-06 / QA-15] persists pendingWrapUpSession & tabLastOnTrackAt cleanly and clears pendingStartupPrompt when startupPromptMode becomes off', async () => {
      const pendingSession = {
        id: 'sess-expired-wrapup',
        intent: '查电路仿真报错',
        startedAt: 1_700_000_000_000,
        endAt: 1_700_001_500_000,
        consecutiveOffTrackCount: 0,
        nudgeCount: 1,
        lastOnTrackTabId: 12,
        tabLastOnTrackUrl: {
          11: 'https://developer.mozilla.org/en-US/docs/Web',
          12: 'https://example.com/ltspice',
        },
        tabLastOnTrackAt: {
          11: 1_700_000_100_000,
          12: 1_700_000_200_000,
        },
        passedUrlCache: {},
        whitelistUrls: [],
        snoozedTabs: {},
        onTrackRefs: [
          {
            title: 'LTspice 接地参考点排查',
            url: 'https://example.com/ltspice',
            visitedAt: 1_700_000_200_000,
          },
        ],
      };

      await setRuntimeState({
        mode: 'idle',
        pendingStartupPrompt: true,
        pendingWrapUpSession: pendingSession,
      });

      const loadedIdle = await getRuntimeState();
      expect(loadedIdle.mode).toBe('idle');
      expect(loadedIdle.pendingStartupPrompt).toBe(true);
      expect(loadedIdle.pendingWrapUpSession).toEqual(pendingSession);
      expect(loadedIdle.pendingWrapUpSession?.tabLastOnTrackAt).toEqual({
        11: 1_700_000_100_000,
        12: 1_700_000_200_000,
      });

      // QA-15: updating startupPromptMode to 'off' immediately clears residual pendingStartupPrompt while preserving pendingWrapUpSession
      await updateUserSettings({
        preferences: { startupPromptMode: 'off' },
      });
      const afterOff = await getRuntimeState();
      expect(afterOff.pendingStartupPrompt).toBeUndefined();
      expect(afterOff.pendingWrapUpSession?.id).toBe('sess-expired-wrapup');

      // setUserSettings with startupPromptMode: 'off' also clears pendingStartupPrompt
      await updateRuntimeState((prev) => ({
        ...prev,
        pendingStartupPrompt: true,
      }));
      expect((await getRuntimeState()).pendingStartupPrompt).toBe(true);
      await setUserSettings({
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_PREFERENCES,
          startupPromptMode: 'off',
        },
      });
      expect((await getRuntimeState()).pendingStartupPrompt).toBeUndefined();

      // N-01 (PRD §3.4): Transitioning into leisure or focusing preserves valid pendingWrapUpSession until explicitly saved or skipped
      const intoLeisure = await setRuntimeState({
        mode: 'leisure',
        leisureEndAt: 1_700_002_000_000,
        pendingWrapUpSession: pendingSession,
      });
      expect(intoLeisure.pendingWrapUpSession).toEqual(pendingSession);

      const intoFocusing = await setRuntimeState({
        mode: 'focusing',
        pendingWrapUpSession: pendingSession,
        session: {
          ...pendingSession,
          id: 'sess-new-focus',
          intent: '新专注任务',
        },
      });
      expect(intoFocusing.pendingWrapUpSession).toEqual(pendingSession);
      expect(intoFocusing.pendingWrapUpQueue).toEqual([pendingSession]);
      expect(intoFocusing.session?.id).toBe('sess-new-focus');
    });

    it('[N-01] normalizes pendingWrapUpQueue with legacy pendingWrapUpSession backward compatibility, deduplicates by id, caps at 20, and omits both when empty', async () => {
      const makePending = (id: string, intent: string, refUrl: string) => ({
        id,
        intent,
        startedAt: 1_700_000_000_000,
        endAt: 1_700_001_200_000,
        consecutiveOffTrackCount: 0,
        nudgeCount: 0,
        tabLastOnTrackUrl: {},
        passedUrlCache: {},
        whitelistUrls: [],
        snoozedTabs: {},
        onTrackRefs: [
          {
            title: `${intent} 参考资料`,
            url: refUrl,
            visitedAt: 1_700_000_300_000,
          },
        ],
      });

      const legacyA = makePending(
        'sess-legacy-a',
        '旧版单字段会话 A',
        'https://example.com/ref-a',
      );

      // 1. Legacy stored RuntimeState containing ONLY pendingWrapUpSession auto-promotes to 1-element pendingWrapUpQueue
      mockStorage.setRaw(STORAGE_KEYS.RUNTIME_STATE, {
        mode: 'idle',
        pendingWrapUpSession: legacyA,
      });

      const migrated = await getRuntimeState();
      expect(migrated.pendingWrapUpSession).toEqual(legacyA);
      expect(migrated.pendingWrapUpQueue).toEqual([legacyA]);
      // Ensure zero shared mutable reference between pendingWrapUpSession and pendingWrapUpQueue[0]
      expect(migrated.pendingWrapUpSession).not.toBe(
        migrated.pendingWrapUpQueue?.[0],
      );
      migrated.pendingWrapUpSession?.onTrackRefs.push({
        title: '外部篡改',
        url: 'https://example.com/mutated',
        visitedAt: 1,
      });
      expect(migrated.pendingWrapUpQueue?.[0]?.onTrackRefs).toHaveLength(1);

      // 2. Deduplicates pendingWrapUpQueue by session.id (preserving head order) and syncs pendingWrapUpSession = queue[0]
      const sessionB = makePending(
        'sess-b',
        '新到期会话 B',
        'https://example.com/ref-b',
      );
      const sessionBDup = makePending(
        'sess-b',
        '重复同 ID 会话 B（应去重丢弃）',
        'https://example.com/ref-b-dup',
      );

      const deduped = await setRuntimeState({
        mode: 'idle',
        pendingWrapUpQueue: [sessionB, legacyA, sessionBDup],
      });
      expect(deduped.pendingWrapUpQueue?.map((s) => s.id)).toEqual([
        'sess-b',
        'sess-legacy-a',
      ]);
      expect(deduped.pendingWrapUpQueue?.[0]?.intent).toBe('新到期会话 B');
      expect(deduped.pendingWrapUpSession).toEqual(sessionB);

      // 3. Caps oversized pendingWrapUpQueue at MAX_PENDING_WRAP_UP_QUEUE (20)
      const oversized = Array.from({ length: 25 }, (_, i) =>
        makePending(
          `sess-cap-${i + 1}`,
          `专注 ${i + 1}`,
          `https://example.com/cap-${i + 1}`,
        ),
      );
      const capped = normalizeRuntimeState({
        mode: 'idle',
        pendingWrapUpQueue: oversized,
      });
      expect(capped.pendingWrapUpQueue).toHaveLength(
        MAX_PENDING_WRAP_UP_QUEUE,
      );
      expect(capped.pendingWrapUpSession?.id).toBe('sess-cap-1');
      expect(
        capped.pendingWrapUpQueue?.[MAX_PENDING_WRAP_UP_QUEUE - 1]?.id,
      ).toBe(`sess-cap-${MAX_PENDING_WRAP_UP_QUEUE}`);

      // 4. Empty queue omits BOTH pendingWrapUpQueue and pendingWrapUpSession
      const emptied = await setRuntimeState({
        mode: 'idle',
        pendingWrapUpQueue: [],
      });
      expect(emptied).toEqual({ mode: 'idle' });
      expect('pendingWrapUpSession' in emptied).toBe(false);
      expect('pendingWrapUpQueue' in emptied).toBe(false);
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

    it('[QA-01] appendSessionLogIfAbsent atomically deduplicates concurrent submissions with 99 existing logs without evicting the earliest record, and cleans legacy duplicate IDs', async () => {
      const makeLog = (
        id: string,
        index: number,
        takeaway = `结论 ${index}`,
      ): SessionLog => ({
        id,
        intent: `意图 ${index}`,
        startedAt: 1_700_000_000_000 + index * 60_000,
        endedAt: 1_700_000_000_000 + index * 60_000 + 30_000,
        durationMin: 15,
        takeaway,
        refs: [{ title: `参考 ${index}`, url: `https://example.com/${index}` }],
        nudgeCount: 0,
      });

      // Seed 99 valid historical logs (newest log-099 at index 0, earliest log-001 at index 98)
      const existing99: SessionLog[] = [];
      for (let i = 99; i >= 1; i -= 1) {
        existing99.push(makeLog(`log-${String(i).padStart(3, '0')}`, i));
      }
      await setSessionLogs(existing99);
      expect(await getSessionLogs()).toHaveLength(99);

      // Add a small async delay to chrome.storage.local.get to force realistic concurrent interleaving if unlocked
      const originalGet = mockStorage.local.get.getMockImplementation()!;
      mockStorage.local.get.mockImplementation(async (keys) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return originalGet(keys);
      });

      const concurrentSubA = makeLog('sess-100', 100, '来自网页收尾弹窗的提交');
      const concurrentSubB = makeLog('sess-100', 100, '来自 Popup 的并发重复提交');

      const [resA, resB] = await Promise.all([
        appendSessionLogIfAbsent(concurrentSubA),
        appendSessionLogIfAbsent(concurrentSubB),
      ]);

      expect(resA.inserted).toBe(true);
      expect(resB.inserted).toBe(false);
      // Second caller receives the canonical already-persisted SessionLog
      expect(resB.log).toEqual(resA.log);
      expect(resB.log.takeaway).toBe('来自网页收尾弹窗的提交');

      const finalLogs = await getSessionLogs();
      expect(finalLogs).toHaveLength(100);
      expect(finalLogs[0]?.id).toBe('sess-100');
      expect(finalLogs.filter((item) => item.id === 'sess-100')).toHaveLength(1);
      // Earliest historical record log-001 MUST NOT be evicted!
      expect(finalLogs[99]?.id).toBe('log-001');

      // Legacy corrupted storage with duplicate IDs is conservatively deduplicated (preserving newest/first entry & order)
      mockStorage.setRaw(STORAGE_KEYS.SESSION_LOGS, [
        makeLog('legacy-dup', 3, '最新保留版'),
        makeLog('legacy-dup', 2, '旧重复脏数据'),
        makeLog('legacy-keep', 1, '正常旧记录'),
      ]);

      const readDeduped = await getSessionLogs();
      expect(readDeduped.map((item) => item.id)).toEqual([
        'legacy-dup',
        'legacy-keep',
      ]);
      expect(readDeduped[0]?.takeaway).toBe('最新保留版');

      const cleanupRes = await appendSessionLogIfAbsent(
        makeLog('legacy-dup', 4, '再次重复提交'),
      );
      expect(cleanupRes.inserted).toBe(false);
      expect(cleanupRes.log.takeaway).toBe('最新保留版');
      expect(cleanupRes.logs.map((item) => item.id)).toEqual([
        'legacy-dup',
        'legacy-keep',
      ]);
    });

    it('[QA-11] withKeyLock recovers cleanly after a storage write rejection, cleans lock map references, and emits zero unhandledRejection events', async () => {
      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        // 1. Direct withKeyLock rejection + queued successor recovery + reference cleanup
        const failFirst = withKeyLock('test-lock-key', async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error('disk-write-failed');
        });
        const succeedSecond = withKeyLock('test-lock-key', async () => {
          return 'recovered-ok';
        });

        expect(getPendingKeyLockCount()).toBe(1);
        await expect(failFirst).rejects.toThrow('disk-write-failed');
        await expect(succeedSecond).resolves.toBe('recovered-ok');

        // Flush macrotask queue so V8/Node would report any orphaned rejected tail promise
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandledRejections).toEqual([]);
        expect(getPendingKeyLockCount()).toBe(0);

        // 2. Real storage wrapper failure (chrome.storage.local.set fails once) -> subsequent writes succeed normally
        const originalSet = mockStorage.local.set.getMockImplementation()!;
        let shouldFailNextSet = true;
        mockStorage.local.set.mockImplementation(async (items) => {
          if (shouldFailNextSet) {
            shouldFailNextSet = false;
            throw new Error('QuotaExceededError: simulated write failure');
          }
          return originalSet(items);
        });

        await expect(
          updateUserSettings({ api: { model: 'failed-model' } }),
        ).rejects.toThrow('QuotaExceededError');

        // Allow microtasks & macrotask turn to settle before next write (exact scenario that triggered unhandled rejection before fix)
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandledRejections).toEqual([]);
        expect(getPendingKeyLockCount()).toBe(0);

        const recovered = await updateUserSettings({
          api: { model: 'deepseek-chat' },
        });
        expect(recovered.api.model).toBe('deepseek-chat');
        expect((await getUserSettings()).api.model).toBe('deepseek-chat');
        expect(getPendingKeyLockCount()).toBe(0);
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });
});
