import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pauseHostPageMedia } from '../src/components/FullscreenShield';
import {
  backToWork,
  buildSnoozeAlarmName,
  cancelFocus,
  completeFocus,
  evaluatePageCheck,
  handleSessionAlarm,
  handleSoftNudgeExpired,
  handleTabRemoved,
  snoozeCurrentPage,
  startFocus,
  switchIntent,
  whitelistCurrentPage,
} from '../src/core/session-engine';
import { getRuntimeState, updateUserSettings } from '../src/core/storage';
import {
  countAllowedPages,
  formatSnoozeButtonLabel,
} from '../src/utils/time';

(
  globalThis as typeof globalThis & {
    defineBackground?: (fn: () => void) => () => void;
  }
).defineBackground = (fn) => fn;

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

interface MockTabRecord {
  id: number;
  url: string;
  active: boolean;
  windowId: number;
}

function installPhase3MockChromeEnv() {
  let store: Record<string, unknown> = {};
  const storageListeners = new Set<StorageChangeListener>();
  const alarms = new Map<string, chrome.alarms.Alarm>();
  const tabs = new Map<number, MockTabRecord>();
  const tabBackStacks = new Map<number, string[]>();
  const sentTabMessages: Array<{ tabId: number; message: unknown }> = [];
  let focusedWindowId: number | null = null;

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
    clear: vi.fn(async (name: string) => alarms.delete(name)),
    clearAll: vi.fn(async () => {
      alarms.clear();
      return true;
    }),
    get: vi.fn(async (name: string) => alarms.get(name)),
    getAll: vi.fn(async () => Array.from(alarms.values())),
  };

  const tabsApi = {
    get: vi.fn(async (tabId: number) => {
      const found = tabs.get(tabId);
      if (!found) {
        throw new Error(`No tab with id: ${tabId}`);
      }
      return { ...found };
    }),
    update: vi.fn(
      async (
        tabId: number,
        updateProperties: { url?: string; active?: boolean },
      ) => {
        const found = tabs.get(tabId);
        if (!found) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        const next: MockTabRecord = {
          ...found,
          ...(updateProperties.url !== undefined
            ? { url: updateProperties.url }
            : {}),
          ...(updateProperties.active !== undefined
            ? { active: updateProperties.active }
            : {}),
        };
        tabs.set(tabId, next);
        return { ...next };
      },
    ),
    remove: vi.fn(async (tabId: number) => {
      tabs.delete(tabId);
      tabBackStacks.delete(tabId);
    }),
    query: vi.fn(
      async (queryInfo?: {
        windowId?: number;
        currentWindow?: boolean;
        active?: boolean;
      }) => {
        let all = Array.from(tabs.values());
        if (typeof queryInfo?.windowId === 'number') {
          all = all.filter((t) => t.windowId === queryInfo.windowId);
        } else if (queryInfo?.currentWindow) {
          const targetWin = focusedWindowId ?? all[0]?.windowId;
          if (targetWin !== undefined) {
            all = all.filter((t) => t.windowId === targetWin);
          }
        }
        if (typeof queryInfo?.active === 'boolean') {
          all = all.filter((t) => t.active === queryInfo.active);
        }
        return all.map((t) => ({ ...t }));
      },
    ),
    goBack: vi.fn(async (tabId?: number) => {
      if (tabId === undefined || !tabs.has(tabId)) {
        throw new Error(`No tab with id: ${String(tabId)}`);
      }
      const stack = tabBackStacks.get(tabId);
      if (!stack || stack.length === 0) {
        throw new Error('Cannot find a next page in history.');
      }
      const prevUrl = stack.pop()!;
      const current = tabs.get(tabId)!;
      tabs.set(tabId, { ...current, url: prevUrl });
    }),
    reload: vi.fn(async (tabId?: number) => {
      if (tabId !== undefined && !tabs.has(tabId)) {
        throw new Error(`No tab with id: ${String(tabId)}`);
      }
    }),
    sendMessage: vi.fn(async (tabId: number, message: unknown) => {
      sentTabMessages.push({ tabId, message });
    }),
    create: vi.fn(async ({ url }: { url?: string }) => {
      const newTab: MockTabRecord = {
        id: 999,
        url: url ?? '',
        active: true,
        windowId: 1,
      };
      tabs.set(newTab.id, newTab);
      return newTab;
    }),
  };

  const windowsApi = {
    update: vi.fn(
      async (windowId: number, updateInfo: { focused?: boolean }) => {
        if (updateInfo.focused) {
          focusedWindowId = windowId;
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

  const actionApi = {
    setBadgeText: vi.fn(async () => undefined),
    setBadgeBackgroundColor: vi.fn(async () => undefined),
    setBadgeTextColor: vi.fn(async () => undefined),
  };

  vi.stubGlobal('chrome', {
    storage: { local, onChanged },
    alarms: alarmsApi,
    tabs: tabsApi,
    windows: windowsApi,
    runtime: runtimeApi,
    action: actionApi,
  });

  return {
    alarms,
    alarmsApi,
    tabs,
    tabsApi,
    windowsApi,
    runtimeApi,
    sentTabMessages,
    getFocusedWindowId: () => focusedWindowId,
    seedTab: (
      tabId: number,
      url: string,
      windowId = 1,
      active = false,
      backStack?: string[],
    ) => {
      tabs.set(tabId, { id: tabId, url, windowId, active });
      if (backStack !== undefined) {
        tabBackStacks.set(tabId, [...backStack]);
      }
    },
  };
}

function stubLlmVerdict(
  status: 'on_track' | 'off_track' | 'uncertain',
  reason: string,
) {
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

describe('Phase 3 progressive interventions, smart fallback, whitelist & snooze', () => {
  let env: ReturnType<typeof installPhase3MockChromeEnv>;

  beforeEach(async () => {
    env = installPhase3MockChromeEnv();
    await updateUserSettings({ api: { apiKey: 'sk-phase3-test' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('SOFT_NUDGE_EXPIRED & consecutive off_track escalation', () => {
    it('increments nudgeCount once on soft nudge timeout without double-counting duplicate reports or subsequent BACK_TO_WORK', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('查电路仿真报错', undefined, t0);
      env.seedTab(10, 'https://www.bilibili.com/video/BV1funny');

      stubLlmVerdict('off_track', '搞笑视频与电路仿真无关');
      const checkRes = await evaluatePageCheck(
        10,
        {
          url: 'https://www.bilibili.com/video/BV1funny',
          title: '搞笑视频合集',
          pageType: 'content',
          snippet: '爆笑盘点',
        },
        t0 + 5_000,
      );
      expect(checkRes.intervention).toBe('soft_nudge');
      expect(checkRes.softNudgeSec).toBe(30);
      expect((await getRuntimeState()).session?.nudgeCount).toBe(0);

      // 30s soft nudge expires -> escalates to shield & increments nudgeCount to 1
      const expiredFirst = await handleSoftNudgeExpired(
        10,
        { url: 'https://www.bilibili.com/video/BV1funny?spm_id_from=333.999' },
        t0 + 35_000,
      );
      expect(expiredFirst.shouldShowShield).toBe(true);
      expect(expiredFirst.runtimeState.session?.nudgeCount).toBe(1);

      // Duplicate SOFT_NUDGE_EXPIRED on the same normalized URL does NOT double-increment nudgeCount
      const expiredDuplicate = await handleSoftNudgeExpired(
        10,
        { url: 'https://www.bilibili.com/video/BV1funny#reply' },
        t0 + 36_000,
      );
      expect(expiredDuplicate.shouldShowShield).toBe(true);
      expect(expiredDuplicate.runtimeState.session?.nudgeCount).toBe(1);

      // User clicks "回到正事" on the shield (single tab without back history) -> falls back to chrome://newtab without double-counting nudgeCount
      const fallback = await backToWork(
        10,
        { currentUrl: 'https://www.bilibili.com/video/BV1funny' },
        t0 + 38_000,
      );
      expect(fallback.strategy).toBe('close_or_newtab');
      expect(fallback.targetUrl).toBe('chrome://newtab');
      expect(fallback.runtimeState.session?.nudgeCount).toBe(1);
      expect(fallback.runtimeState.session?.consecutiveOffTrackCount).toBe(0);
    });

    it('immediately returns fullscreen_shield on 2nd distinct off_track page and rejects SOFT_NUDGE_EXPIRED when idle or whitelisted', async () => {
      const t0 = 1_700_000_000_000;

      // Idle mode -> shouldShowShield: false
      const idleExpired = await handleSoftNudgeExpired(1, {
        url: 'https://weibo.com/hot',
      });
      expect(idleExpired.shouldShowShield).toBe(false);

      await startFocus('阅读 Vite 源码', undefined, t0);
      stubLlmVerdict('off_track', '娱乐内容与源码阅读无关');

      const firstOff = await evaluatePageCheck(
        1,
        {
          url: 'https://weibo.com/hot',
          title: '微博热搜',
          pageType: 'feed',
          snippet: '明星八卦',
        },
        t0 + 5_000,
      );
      expect(firstOff.intervention).toBe('soft_nudge');

      const secondOff = await evaluatePageCheck(
        2,
        {
          url: 'https://item.taobao.com/item.htm?id=888',
          title: '机械键盘特卖',
          pageType: 'content',
          snippet: '购物促销',
        },
        t0 + 12_000,
      );
      expect(secondOff.intervention).toBe('fullscreen_shield');
      expect(secondOff.shieldTrigger).toBe('consecutive_off_track');
      expect((await getRuntimeState()).session?.nudgeCount).toBe(1);

      // Whitelisting weibo.com/hot prevents SOFT_NUDGE_EXPIRED on tab 1 from upgrading to shield
      await whitelistCurrentPage(
        1,
        { url: 'https://weibo.com/hot', title: '微博技术话题' },
        t0 + 15_000,
      );
      const whitelistedExpired = await handleSoftNudgeExpired(
        1,
        { url: 'https://weibo.com/hot' },
        t0 + 35_000,
      );
      expect(whitelistedExpired.shouldShowShield).toBe(false);
    });
  });

  describe('BACK_TO_WORK 3-tier smart fallback (Case A / B / C)', () => {
    it('Case A (same_tab_previous_url): navigates current tab back to its last on_track URL without closing the tab', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('查 LTspice 仿真教程', undefined, t0);

      const tutorialUrl = 'https://www.bilibili.com/video/BV1ltspiceTutorial';
      const funnyUrl = 'https://www.bilibili.com/video/BV1catFunny';
      env.seedTab(5, tutorialUrl, 1, true);

      // 1. Tutorial judged on_track on tab 5
      stubLlmVerdict('on_track', 'LTspice 电路仿真教程');
      await evaluatePageCheck(
        5,
        {
          url: tutorialUrl,
          title: 'LTspice 零基础仿真教程',
          pageType: 'content',
          snippet: '讲解仿真参数与接地设置',
        },
        t0 + 10_000,
      );

      // 2. Same tab 5 clicks recommended funny video -> off_track
      env.seedTab(5, funnyUrl, 1, true);
      stubLlmVerdict('off_track', '萌宠搞笑视频');
      await evaluatePageCheck(
        5,
        {
          url: funnyUrl,
          title: '猫咪搞笑瞬间',
          pageType: 'content',
          snippet: '猫咪翻车合集',
        },
        t0 + 25_000,
      );

      // 3. Click "回到正事" on tab 5 -> hits Case A
      const res = await backToWork(5, { currentUrl: funnyUrl }, t0 + 30_000);

      expect(res.strategy).toBe('same_tab_previous_url');
      expect(res.targetTabId).toBe(5);
      expect(res.targetUrl).toBe(tutorialUrl);
      expect(env.tabsApi.update).toHaveBeenCalledWith(5, { url: tutorialUrl });
      expect(env.tabsApi.remove).not.toHaveBeenCalled();
      expect(env.tabs.get(5)?.url).toBe(tutorialUrl);
      expect(res.runtimeState.session?.consecutiveOffTrackCount).toBe(0);
      expect(res.runtimeState.session?.lastOffTrackNormalizedUrl).toBeUndefined();
      // Early pullback from soft nudge counts as 1 pullback
      expect(res.runtimeState.session?.nudgeCount).toBe(1);
    });

    it('Case B (switch_to_on_track_tab): activates surviving on_track tab, focuses its window, and closes current off_track tab', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('排查 WXT 构建配置', undefined, t0);

      const docsUrl = 'https://wxt.dev/guide/essentials/content-scripts.html';
      const offTrackUrl = 'https://weibo.com/hot';
      env.seedTab(2, docsUrl, 10, false);
      env.seedTab(8, offTrackUrl, 20, true);

      // Tab 2 visited WXT docs (on_track)
      stubLlmVerdict('on_track', 'WXT 官方开发文档');
      await evaluatePageCheck(
        2,
        {
          url: docsUrl,
          title: 'Content Scripts - WXT',
          pageType: 'content',
          snippet: 'createShadowRootUi guide',
        },
        t0 + 5_000,
      );

      // Tab 8 opened Weibo hot list (off_track)
      stubLlmVerdict('off_track', '微博娱乐热搜');
      await evaluatePageCheck(
        8,
        {
          url: offTrackUrl,
          title: '微博热搜榜',
          pageType: 'feed',
          snippet: '明星综艺讨论',
        },
        t0 + 20_000,
      );

      const res = await backToWork(8, { currentUrl: offTrackUrl }, t0 + 25_000);

      expect(res.strategy).toBe('switch_to_on_track_tab');
      expect(res.targetTabId).toBe(2);
      expect(res.targetUrl).toBe(docsUrl);
      expect(env.tabsApi.update).toHaveBeenCalledWith(2, { active: true });
      expect(env.windowsApi.update).toHaveBeenCalledWith(10, { focused: true });
      expect(env.getFocusedWindowId()).toBe(10);
      expect(env.tabsApi.remove).toHaveBeenCalledWith(8);
      expect(env.tabs.has(8)).toBe(false);
      expect(env.tabs.get(2)?.active).toBe(true);
      expect(res.runtimeState.session?.consecutiveOffTrackCount).toBe(0);
    });

    it('[QA-06] Case B multi-tab fallback: tracks tabLastOnTrackAt, recomputes lastOnTrackTabId on handleTabRemoved, and falls back to earlier surviving Tab A when Tab B is closed', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('排查 TypeScript 与 WXT 类型构建', undefined, t0);

      const tabAUrl = 'https://www.typescriptlang.org/tsconfig';
      const tabBUrl = 'https://wxt.dev/guide/essentials/config.html';
      const tabCUrl = 'https://github.com/wxt-dev/wxt/issues/1';
      env.seedTab(2, tabAUrl, 1, false);
      env.seedTab(3, tabBUrl, 1, false);
      env.seedTab(4, tabCUrl, 1, false);

      // 1. Tab A (id 2) judged on_track at t0 + 5s
      stubLlmVerdict('on_track', 'TSConfig 官方文档');
      await evaluatePageCheck(
        2,
        {
          url: tabAUrl,
          title: 'TSConfig Reference',
          pageType: 'content',
          snippet: 'compilerOptions reference',
        },
        t0 + 5_000,
      );

      // 2. Tab B (id 3) judged on_track at t0 + 15s
      stubLlmVerdict('on_track', 'WXT 配置文档');
      await evaluatePageCheck(
        3,
        {
          url: tabBUrl,
          title: 'Configuration - WXT',
          pageType: 'content',
          snippet: 'wxt.config.ts options',
        },
        t0 + 15_000,
      );

      // 3. Tab C (id 4) manually whitelisted as on_track at t0 + 25s
      await whitelistCurrentPage(
        4,
        { url: tabCUrl, title: 'WXT Issue #1' },
        t0 + 25_000,
      );

      let state = await getRuntimeState();
      expect(state.session?.lastOnTrackTabId).toBe(4);
      expect(state.session?.tabLastOnTrackAt).toEqual({
        2: t0 + 5_000,
        3: t0 + 15_000,
        4: t0 + 25_000,
      });

      // 4. Closing Tab C via handleTabRemoved(4) cleans Tab C and recomputes lastOnTrackTabId -> Tab B (id 3)
      env.tabs.delete(4);
      await handleTabRemoved(4);
      state = await getRuntimeState();
      expect(state.session?.lastOnTrackTabId).toBe(3);
      expect(state.session?.tabLastOnTrackUrl[4]).toBeUndefined();
      expect(state.session?.tabLastOnTrackAt?.[4]).toBeUndefined();

      // 5. Now Tab B (id 3) is closed right before BACK_TO_WORK (even before handleTabRemoved(3) runs!), while Tab A (id 2) is still alive
      env.tabs.delete(3);

      // User opens off-track Tab D (id 9) with no back history
      env.seedTab(9, 'https://weibo.com/hot', 1, true, []);
      stubLlmVerdict('off_track', '微博娱乐热搜');
      await evaluatePageCheck(
        9,
        {
          url: 'https://weibo.com/hot',
          title: '微博热搜',
          pageType: 'feed',
          snippet: '娱乐八卦榜单',
        },
        t0 + 40_000,
      );

      // BACK_TO_WORK tries dead Tab B (3), then finds surviving Tab A (2) via tabLastOnTrackAt descending order!
      const fallback = await backToWork(
        9,
        { currentUrl: 'https://weibo.com/hot' },
        t0 + 45_000,
      );

      expect(fallback.strategy).toBe('switch_to_on_track_tab');
      expect(fallback.targetTabId).toBe(2);
      expect(fallback.targetUrl).toBe(tabAUrl);
      expect(env.tabsApi.update).toHaveBeenCalledWith(2, { active: true });
      expect(env.tabsApi.remove).toHaveBeenCalledWith(9);
      expect(env.tabs.has(9)).toBe(false);
      expect(env.tabs.get(2)?.active).toBe(true);
      // Dead Tab B (3) is purged and lastOnTrackTabId points to surviving Tab A (2)
      expect(fallback.runtimeState.session?.lastOnTrackTabId).toBe(2);
      expect(
        fallback.runtimeState.session?.tabLastOnTrackUrl[3],
      ).toBeUndefined();
      expect(
        fallback.runtimeState.session?.tabLastOnTrackAt?.[3],
      ).toBeUndefined();
    });

    it('Case B -> Case C degradation: degrades cleanly when previous on_track tab was closed (closes off-track tab if other tabs exist in window)', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('阅读 React 19 发布说明', undefined, t0);

      env.seedTab(3, 'https://react.dev/blog/2024/12/05/react-19', 1, false);
      stubLlmVerdict('on_track', 'React 19 官方博客');
      await evaluatePageCheck(
        3,
        {
          url: 'https://react.dev/blog/2024/12/05/react-19',
          title: 'React v19',
          pageType: 'content',
          snippet: 'Actions and useActionState',
        },
        t0 + 5_000,
      );

      // Simulate user closing tab 3 manually without handleTabRemoved firing yet, while tab 4 (neutral/other tab) remains in window 1
      env.tabs.delete(3);
      env.seedTab(4, 'https://google.com/', 1, false);

      // User opens brand-new tab 9 (no back history) to a specific JD item page and goes off_track
      env.seedTab(9, 'https://item.jd.com/1000123456.html', 1, true, []);
      stubLlmVerdict('off_track', '电商单品闲逛');
      await evaluatePageCheck(
        9,
        {
          url: 'https://item.jd.com/1000123456.html',
          title: '京东数码单品',
          pageType: 'content',
          snippet: '百亿补贴数码家电',
        },
        t0 + 60_000,
      );

      const res = await backToWork(
        9,
        { currentUrl: 'https://item.jd.com/1000123456.html' },
        t0 + 65_000,
      );

      expect(env.tabsApi.goBack).toHaveBeenCalledWith(9);
      expect(res.strategy).toBe('close_or_newtab');
      expect(res.targetTabId).toBe(9);
      expect(res.targetUrl).toBeUndefined();
      expect(env.tabsApi.remove).toHaveBeenCalledWith(9);
      expect(env.tabs.has(9)).toBe(false);
      expect(env.tabs.has(4)).toBe(true);
      // Dead lastOnTrackTabId (3) is cleaned up
      expect(res.runtimeState.session?.lastOnTrackTabId).toBeUndefined();
      expect(res.runtimeState.session?.consecutiveOffTrackCount).toBe(0);
    });

    it('Case C.1 (history_go_back): prefers chrome.tabs.goBack(currentTabId) when tab has back history on non-portal or already-refreshed feed pages', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('调研 WebGPU 渲染管线', undefined, t0);

      // Tab 4 navigated from Google search to Zhihu hot list (non-portal feed) before any on_track verdict was recorded
      env.seedTab(
        4,
        'https://www.zhihu.com/hot',
        1,
        true,
        ['https://www.google.com/search?q=webgpu+pipeline'],
      );

      const goBackRes = await backToWork(
        4,
        { currentUrl: 'https://www.zhihu.com/hot' },
        t0 + 50_000,
      );

      expect(goBackRes.strategy).toBe('history_go_back');
      expect(goBackRes.targetTabId).toBe(4);
      expect(env.tabsApi.goBack).toHaveBeenCalledWith(4);
      expect(env.tabsApi.remove).not.toHaveBeenCalled();
      expect(env.tabs.get(4)?.url).toBe(
        'https://www.google.com/search?q=webgpu+pipeline',
      );

      // Same-URL feed edge case on x.com/explore: passed initially, then scrolled off-track on the exact same normalized URL -> uses goBack instead of looping to x.com/explore
      env.seedTab(
        6,
        'https://x.com/explore',
        1,
        true,
        ['https://gpuweb.github.io/gpuweb/'],
      );
      stubLlmVerdict('on_track', '首屏技术推文');
      await evaluatePageCheck(
        6,
        {
          url: 'https://x.com/explore',
          title: 'Explore / X',
          pageType: 'feed',
          snippet: 'WebGPU compute shader benchmarks',
        },
        t0 + 100_000,
      );

      stubLlmVerdict('off_track', '滚动进入娱乐八卦流');
      await evaluatePageCheck(
        6,
        {
          url: 'https://x.com/explore?utm_source=timeline',
          title: 'Explore / X',
          pageType: 'feed',
          snippet: '明星绯闻热搜',
          isFeedRecheck: true,
        },
        t0 + 165_000,
      );

      const feedFallback = await backToWork(
        6,
        { currentUrl: 'https://x.com/explore?utm_source=timeline' },
        t0 + 170_000,
      );
      expect(feedFallback.strategy).toBe('history_go_back');
      expect(env.tabs.get(6)?.url).toBe('https://gpuweb.github.io/gpuweb/');
    });

    it('Case C.2 (close_or_newtab): closes current tab when >1 tabs exist in window, or navigates to chrome://newtab when it is the last tab in window', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('编写 TypeScript 编译器插件', undefined, t0);

      // Multi-tab window (window 1 has tab 30 and tab 31; tab 31 has no back history)
      env.seedTab(30, 'chrome://newtab', 1, false, []);
      env.seedTab(31, 'https://weibo.com/hot', 1, true, []);

      const multiTabRes = await backToWork(
        31,
        { currentUrl: 'https://weibo.com/hot' },
        t0 + 20_000,
      );
      expect(multiTabRes.strategy).toBe('close_or_newtab');
      expect(multiTabRes.targetTabId).toBe(31);
      expect(multiTabRes.targetUrl).toBeUndefined();
      expect(env.tabsApi.remove).toHaveBeenCalledWith(31);
      expect(env.tabs.has(31)).toBe(false);
      expect(env.tabs.has(30)).toBe(true);

      // Single-tab window (window 2 only has tab 40 with no back history -> must NOT close window 2, navigates to chrome://newtab)
      env.tabsApi.remove.mockClear();
      env.seedTab(40, 'https://www.douyin.com/', 2, true, []);

      const singleTabRes = await backToWork(
        40,
        { currentUrl: 'https://www.douyin.com/' },
        t0 + 40_000,
      );
      expect(singleTabRes.strategy).toBe('close_or_newtab');
      expect(singleTabRes.targetTabId).toBe(40);
      expect(singleTabRes.targetUrl).toBe('chrome://newtab');
      expect(env.tabsApi.remove).not.toHaveBeenCalled();
      expect(env.tabsApi.update).toHaveBeenCalledWith(40, {
        url: 'chrome://newtab',
      });
      expect(env.tabs.get(40)?.url).toBe('chrome://newtab');
    });
  });

  describe('WHITELIST_CURRENT_PAGE ("这页算正事")', () => {
    it('adds normalized URL to whitelistUrls without duplicates, records onTrackRefs & tab history, resets off-track count, and clears snooze alarm', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('做竞品 UI 视觉调研', undefined, t0);
      env.seedTab(
        12,
        'https://www.xiaohongshu.com/explore/66aabbcc?xsec_token=secret&utm_source=copy',
      );

      // Simulate off-track + snooze active on tab 12
      stubLlmVerdict('off_track', '穿搭生活笔记');
      await evaluatePageCheck(
        12,
        {
          url: 'https://www.xiaohongshu.com/explore/66aabbcc?xsec_token=secret',
          title: '极简卡片排版参考 - 小红书',
          pageType: 'content',
          snippet: '卡片排版设计灵感',
        },
        t0 + 10_000,
      );
      await snoozeCurrentPage(
        12,
        {
          url: 'https://www.xiaohongshu.com/explore/66aabbcc?xsec_token=secret',
        },
        t0 + 15_000,
      );
      expect(env.alarms.has(buildSnoozeAlarmName(12))).toBe(true);

      // User clicks "这页算正事"
      const wlFirst = await whitelistCurrentPage(
        12,
        {
          url: 'https://www.xiaohongshu.com/explore/66aabbcc?xsec_token=secret&utm_source=copy#comment',
          title: '极简卡片排版参考 - 小红书',
        },
        t0 + 20_000,
      );

      expect(wlFirst.normalizedUrl).toBe(
        'https://www.xiaohongshu.com/explore/66aabbcc',
      );
      expect(wlFirst.runtimeState.session?.whitelistUrls).toEqual([
        'https://www.xiaohongshu.com/explore/66aabbcc',
      ]);
      expect(wlFirst.runtimeState.session?.consecutiveOffTrackCount).toBe(0);
      expect(
        wlFirst.runtimeState.session?.lastOffTrackNormalizedUrl,
      ).toBeUndefined();
      expect(wlFirst.runtimeState.session?.lastOnTrackTabId).toBe(12);
      expect(wlFirst.runtimeState.session?.tabLastOnTrackUrl[12]).toContain(
        'https://www.xiaohongshu.com/explore/66aabbcc',
      );
      expect(wlFirst.runtimeState.session?.snoozedTabs[12]).toBeUndefined();
      expect(env.alarms.has(buildSnoozeAlarmName(12))).toBe(false);
      expect(wlFirst.runtimeState.session?.onTrackRefs).toEqual([
        {
          title: '极简卡片排版参考 - 小红书',
          url: 'https://www.xiaohongshu.com/explore/66aabbcc',
          visitedAt: t0 + 20_000,
        },
      ]);

      // Calling whitelistCurrentPage again with different tracking params deduplicates cleanly
      const wlSecond = await whitelistCurrentPage(
        12,
        {
          url: 'https://www.xiaohongshu.com/explore/66aabbcc?spm_id_from=123',
          title: '极简卡片排版参考 - 小红书',
        },
        t0 + 25_000,
      );
      expect(wlSecond.runtimeState.session?.whitelistUrls).toHaveLength(1);

      // Subsequent evaluatePageCheck hits Layer 2 whitelist with zero LLM requests
      const llmSpy = stubLlmVerdict('off_track', '不应调用模型');
      const recheck = await evaluatePageCheck(
        12,
        {
          url: 'https://www.xiaohongshu.com/explore/66aabbcc',
          title: '极简卡片排版参考 - 小红书',
          pageType: 'content',
          snippet: '卡片排版设计灵感',
        },
        t0 + 30_000,
      );
      expect(recheck.layer).toBe('whitelist');
      expect(recheck.intervention).toBe('none');
      expect(llmSpy).not.toHaveBeenCalled();
    });
  });

  describe('SNOOZE_CURRENT_PAGE ("再看 2 分钟") & chrome.alarms lifecycle', () => {
    it('creates per-tab chrome.alarms, skips detection during snooze, and dispatches UI_SHOW_FULLSCREEN_SHIELD on expiry if still on off_track page', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('写单元测试', undefined, t0);

      const offUrl = 'https://www.bilibili.com/video/BV1gameStream';
      env.seedTab(7, `${offUrl}?spm_id_from=333.1007`, 1, true);

      stubLlmVerdict('off_track', '游戏直播回放与写单测无关');
      await evaluatePageCheck(
        7,
        {
          url: `${offUrl}?spm_id_from=333.1007`,
          title: '年度游戏实况回放',
          pageType: 'content',
          snippet: '游戏通关实况',
        },
        t0 + 5_000,
      );

      // Escalate to shield first (nudgeCount = 1)
      await handleSoftNudgeExpired(7, { url: offUrl }, t0 + 35_000);
      expect((await getRuntimeState()).session?.nudgeCount).toBe(1);

      // Click "再看 2 分钟" -> creates alarm `lock-in-pls:snooze:7` for t0 + 35s + 120s
      const snoozeRes = await snoozeCurrentPage(
        7,
        { url: `${offUrl}?spm_id_from=333.1007` },
        t0 + 35_000,
      );
      const expectedUntil = t0 + 35_000 + 120_000;
      expect(snoozeRes.snoozeUntil).toBe(expectedUntil);
      expect(snoozeRes.runtimeState.session?.snoozedTabs[7]).toBe(
        expectedUntil,
      );
      expect(
        env.alarms.get('lock-in-pls:snooze:7')?.scheduledTime,
      ).toBe(expectedUntil);

      // During snooze window: evaluatePageCheck hits Layer 2 snooze with zero LLM calls
      const llmSpy = stubLlmVerdict('off_track', '不应调用');
      const midSnoozeCheck = await evaluatePageCheck(
        7,
        {
          url: offUrl,
          title: '年度游戏实况回放',
          pageType: 'content',
          snippet: '游戏通关实况',
        },
        t0 + 90_000,
      );
      expect(midSnoozeCheck.layer).toBe('snooze');
      expect(midSnoozeCheck.intervention).toBe('none');
      expect(llmSpy).not.toHaveBeenCalled();

      // Simulate MV3 Service Worker waking up on `lock-in-pls:snooze:7` alarm while tab 7 is still on same video (with different tracking query)
      env.seedTab(7, `${offUrl}?vd_source=abcdef`, 1, true);
      const alarmResult = await handleSessionAlarm(
        'lock-in-pls:snooze:7',
        expectedUntil + 50,
      );

      expect(alarmResult.expired).toBe(false);
      expect(alarmResult.runtimeState.session?.snoozedTabs[7]).toBeUndefined();
      expect(alarmResult.runtimeState.session?.nudgeCount).toBe(2);
      expect(alarmResult.snoozeShieldCommand).toEqual({
        tabId: 7,
        command: {
          type: 'UI_SHOW_FULLSCREEN_SHIELD',
          payload: {
            url: `${offUrl}?vd_source=abcdef`,
            intent: '写单元测试',
            reason: '游戏直播回放与写单测无关',
            startedAt: t0,
            trigger: 'snooze_expired',
            canReloadPortal: false,
          },
        },
      });
      expect(env.sentTabMessages).toHaveLength(1);
      expect(env.sentTabMessages[0]).toEqual({
        tabId: 7,
        message: alarmResult.snoozeShieldCommand?.command,
      });
    });

    it('does NOT re-open shield on snooze alarm if user already navigated away to another page', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('看 MDN Web API', undefined, t0);
      env.seedTab(15, 'https://weibo.com/hot', 1, true);

      await snoozeCurrentPage(
        15,
        { url: 'https://weibo.com/hot', durationSec: 120, reason: '刷微博热搜' },
        t0 + 10_000,
      );

      // Before snooze expires, user navigated tab 15 to MDN
      env.seedTab(
        15,
        'https://developer.mozilla.org/en-US/docs/Web/API/AbortController',
        1,
        true,
      );

      const alarmRes = await handleSessionAlarm(
        buildSnoozeAlarmName(15),
        t0 + 130_500,
      );
      expect(alarmRes.snoozeShieldCommand).toBeUndefined();
      expect(env.sentTabMessages).toHaveLength(0);
      expect(alarmRes.runtimeState.session?.snoozedTabs[15]).toBeUndefined();
      expect(alarmRes.runtimeState.session?.nudgeCount).toBe(0);
    });

    it('cleans up per-tab snooze alarms on tab removal, intent switch, completeFocus, and cancelFocus', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('调试 Service Worker', 30, t0);
      env.seedTab(21, 'https://weibo.com/hot');
      env.seedTab(22, 'https://www.taobao.com/');
      env.seedTab(23, 'https://www.douyin.com/');

      await snoozeCurrentPage(21, { url: 'https://weibo.com/hot' }, t0 + 1_000);
      await snoozeCurrentPage(
        22,
        { url: 'https://www.taobao.com/' },
        t0 + 2_000,
      );
      expect(env.alarms.has('lock-in-pls:snooze:21')).toBe(true);
      expect(env.alarms.has('lock-in-pls:snooze:22')).toBe(true);

      // Closing tab 21 removes only tab 21's snooze alarm & state entry
      await handleTabRemoved(21);
      expect(env.alarms.has('lock-in-pls:snooze:21')).toBe(false);
      expect(env.alarms.has('lock-in-pls:snooze:22')).toBe(true);
      expect((await getRuntimeState()).session?.snoozedTabs[21]).toBeUndefined();
      expect((await getRuntimeState()).session?.snoozedTabs[22]).toBeDefined();

      // Switching intent clears remaining snooze alarms & entries
      await switchIntent('新专注意图', t0 + 10_000);
      expect(env.alarms.has('lock-in-pls:snooze:22')).toBe(false);
      expect((await getRuntimeState()).session?.snoozedTabs).toEqual({});

      // cancelFocus clears all snooze alarms
      await snoozeCurrentPage(
        23,
        { url: 'https://www.douyin.com/' },
        t0 + 15_000,
      );
      expect(env.alarms.has('lock-in-pls:snooze:23')).toBe(true);
      await cancelFocus(t0 + 20_000);
      expect(env.alarms.size).toBe(0);

      // completeFocus also clears all snooze alarms
      await startFocus('第二轮专注', undefined, t0 + 30_000);
      await snoozeCurrentPage(
        23,
        { url: 'https://www.douyin.com/' },
        t0 + 35_000,
      );
      expect(env.alarms.has('lock-in-pls:snooze:23')).toBe(true);
      await completeFocus({ skipWrapUp: true }, t0 + 40_000);
      expect(env.alarms.size).toBe(0);
    });
  });

  describe('UI helper functions (formatSnoozeButtonLabel, countAllowedPages, pauseHostPageMedia)', () => {
    it('formats dynamic snooze button copy accurately for minutes and seconds', () => {
      expect(formatSnoozeButtonLabel(120)).toBe('再看 2 分钟');
      expect(formatSnoozeButtonLabel(60)).toBe('再看 1 分钟');
      expect(formatSnoozeButtonLabel(300)).toBe('再看 5 分钟');
      expect(formatSnoozeButtonLabel(45)).toBe('再看 45 秒');
      expect(formatSnoozeButtonLabel(90)).toBe('再看 1 分 30 秒');
      expect(formatSnoozeButtonLabel(0)).toBe('再看 2 分钟');
    });

    it('counts unique allowed pages across cache, whitelist, and onTrackRefs', () => {
      const count = countAllowedPages({
        id: 'sess-1',
        intent: '查资料',
        startedAt: 1_000,
        consecutiveOffTrackCount: 0,
        nudgeCount: 0,
        tabLastOnTrackUrl: {},
        passedUrlCache: {
          'https://a.com/doc': {
            status: 'on_track',
            reason: 'doc',
            judgedAt: 1_100,
          },
          'https://b.com/neutral': {
            status: 'uncertain',
            reason: 'neutral',
            judgedAt: 1_200,
          },
          'https://c.com/off': {
            status: 'off_track',
            reason: 'off',
            judgedAt: 1_300,
          },
        },
        whitelistUrls: ['https://a.com/doc', 'https://d.com/white'],
        snoozedTabs: {},
        onTrackRefs: [
          { title: 'A', url: 'https://a.com/doc', visitedAt: 1_100 },
          { title: 'E', url: 'https://e.com/ref', visitedAt: 1_400 },
        ],
      });
      expect(count).toBe(4);
    });

    it('silently pauses playing video/audio elements and ignores restricted media errors', () => {
      const pausePlaying = vi.fn();
      const pauseAlreadyPaused = vi.fn();
      const pauseThrowing = vi.fn(() => {
        throw new Error('DOMException: blocked');
      });

      const fakeDoc = {
        querySelectorAll: vi.fn(() => [
          { paused: false, pause: pausePlaying },
          { paused: true, pause: pauseAlreadyPaused },
          { paused: false, pause: pauseThrowing },
        ]),
      } as unknown as Document;

      expect(() => pauseHostPageMedia(fakeDoc)).not.toThrow();
      expect(pausePlaying).toHaveBeenCalledTimes(1);
      expect(pauseAlreadyPaused).not.toHaveBeenCalled();
      expect(pauseThrowing).toHaveBeenCalledTimes(1);
    });
  });

  describe('Phase 6 homepage portal reload-once vs immersive feed strict evacuation', () => {
    it('Bilibili homepage (searchable_portal): 1st interception reloads portal home in-place and records count = 1; 2nd interception revokes exemption and strictly evacuates', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('查 LTspice 电路仿真教程', undefined, t0);

      // Existing on_track reference tab 2 (GitHub docs)
      const githubUrl = 'https://github.com/wxt-dev/wxt';
      env.seedTab(2, githubUrl, 1, false);
      stubLlmVerdict('on_track', '开源技术文档');
      await evaluatePageCheck(
        2,
        {
          url: githubUrl,
          title: 'wxt-dev/wxt',
          pageType: 'content',
          snippet: 'Next-gen web extension framework',
        },
        t0 + 5_000,
      );

      // User opens Bilibili homepage on tab 10 and gets distracted scrolling recommended feed
      const biliHomeUrl = 'https://www.bilibili.com/?spm_id_from=333.1007';
      env.seedTab(10, biliHomeUrl, 1, true, []);
      stubLlmVerdict('off_track', '停留在首页刷娱乐推荐瀑布流');

      const firstCheck = await evaluatePageCheck(
        10,
        {
          url: biliHomeUrl,
          title: '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili',
          pageType: 'homepage',
          snippet: '搞笑整活 热门综艺 动漫番剧推荐',
        },
        t0 + 55_000,
      );
      expect(firstCheck.intervention).toBe('soft_nudge');
      expect(firstCheck.canReloadPortal).toBe(true);

      // Soft nudge 30s expires -> escalates to shield with canReloadPortal: true
      const firstShield = await handleSoftNudgeExpired(
        10,
        { url: biliHomeUrl },
        t0 + 86_000,
      );
      expect(firstShield.shouldShowShield).toBe(true);
      expect(firstShield.canReloadPortal).toBe(true);

      // 1st click on primary button ("刷新首页去搜正事") -> reloads tab 10 in-place without closing or switching away
      const firstFallback = await backToWork(
        10,
        { currentUrl: biliHomeUrl },
        t0 + 88_000,
      );
      expect(firstFallback.strategy).toBe('reload_portal_home');
      expect(firstFallback.targetTabId).toBe(10);
      expect(env.tabsApi.reload).toHaveBeenCalledTimes(1);
      expect(env.tabsApi.reload).toHaveBeenCalledWith(10);
      expect(env.tabsApi.remove).not.toHaveBeenCalled();
      expect(env.tabs.has(10)).toBe(true);
      expect(
        firstFallback.runtimeState.session?.portalRefreshCountByUrl,
      ).toEqual({
        'https://www.bilibili.com/': 1,
      });
      expect(
        firstFallback.runtimeState.session?.consecutiveOffTrackCount,
      ).toBe(0);
      expect(
        firstFallback.runtimeState.session?.lastOffTrackNormalizedUrl,
      ).toBeUndefined();

      // User STILL scrolls Bilibili homepage waterfall and gets intercepted a 2nd time (even with different tracking params)
      const secondCheck = await evaluatePageCheck(
        10,
        {
          url: 'https://www.bilibili.com/?vd_source=xyz999',
          title: '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili',
          pageType: 'homepage',
          snippet: '继续刷搞笑生活区推荐视频',
        },
        t0 + 150_000,
      );
      expect(secondCheck.canReloadPortal).toBe(false);

      const secondShield = await handleSoftNudgeExpired(
        10,
        { url: 'https://www.bilibili.com/' },
        t0 + 181_000,
      );
      expect(secondShield.shouldShowShield).toBe(true);
      expect(secondShield.canReloadPortal).toBe(false);

      // 2nd click on primary button ("回到正事") -> reload exemption is revoked, strictly evacuates via Case B (switches to GitHub tab 2 and closes tab 10)
      const secondFallback = await backToWork(
        10,
        { currentUrl: 'https://www.bilibili.com/' },
        t0 + 183_000,
      );
      expect(secondFallback.strategy).toBe('switch_to_on_track_tab');
      expect(secondFallback.targetTabId).toBe(2);
      expect(env.tabsApi.reload).toHaveBeenCalledTimes(1);
      expect(env.tabsApi.remove).toHaveBeenCalledWith(10);
      expect(env.tabs.has(10)).toBe(false);
    });

    it('Douyin homepage & YouTube Shorts (immersive_feed): zero portal reload exemption on 1st interception, strictly evacuating immediately', async () => {
      const t0 = 1_700_000_000_000;
      await startFocus('编写编译器前端', undefined, t0);

      // Seed surviving on_track tab 1
      env.seedTab(1, 'https://www.typescriptlang.org/docs/', 1, false);
      stubLlmVerdict('on_track', 'TypeScript 官方文档');
      await evaluatePageCheck(
        1,
        {
          url: 'https://www.typescriptlang.org/docs/',
          title: 'TypeScript Docs',
          pageType: 'content',
          snippet: 'Compiler API reference',
        },
        t0 + 2_000,
      );

      // 1. Douyin web homepage on tab 20 -> canReloadPortal: false on 1st interception -> strict Case B evacuation
      env.seedTab(20, 'https://www.douyin.com/', 1, true, []);
      stubLlmVerdict('off_track', '全屏娱乐短视频流');
      const douyinCheck = await evaluatePageCheck(
        20,
        {
          url: 'https://www.douyin.com/',
          title: '抖音-记录美好生活',
          pageType: 'homepage',
          snippet: '热门搞笑舞蹈短视频',
        },
        t0 + 6_000,
      );
      expect(douyinCheck.canReloadPortal).toBe(false);

      const douyinFallback = await backToWork(
        20,
        { currentUrl: 'https://www.douyin.com/' },
        t0 + 8_000,
      );
      expect(douyinFallback.strategy).toBe('switch_to_on_track_tab');
      expect(douyinFallback.targetTabId).toBe(1);
      expect(env.tabsApi.reload).not.toHaveBeenCalled();
      expect(env.tabsApi.remove).toHaveBeenCalledWith(20);

      // 2. YouTube Shorts on tab 21 -> even though youtube.com root is searchable_portal, /shorts has zero reload exemption
      env.seedTab(21, 'https://www.youtube.com/shorts/abc123', 1, true, []);
      stubLlmVerdict('off_track', 'YouTube Shorts 娱乐短视频');
      const shortsCheck = await evaluatePageCheck(
        21,
        {
          url: 'https://www.youtube.com/shorts/abc123',
          title: 'Funny Cat Short - YouTube',
          pageType: 'feed',
          snippet: 'Viral cat short clip',
        },
        t0 + 15_000,
      );
      expect(shortsCheck.canReloadPortal).toBe(false);

      const shortsFallback = await backToWork(
        21,
        { currentUrl: 'https://www.youtube.com/shorts/abc123' },
        t0 + 16_000,
      );
      expect(shortsFallback.strategy).toBe('switch_to_on_track_tab');
      expect(shortsFallback.targetTabId).toBe(1);
      expect(env.tabsApi.reload).not.toHaveBeenCalled();
      expect(env.tabsApi.remove).toHaveBeenCalledWith(21);
    });
  });

  describe('Phase 7.0-D [N-04] cross-tab Soft Nudge early backToWork nudgeCount settlement race fix', () => {
    it('settles nudgeCount = 1 atomically before tabs.update/windows.update even when activated on_track tab hits Layer 2 cache during a 75ms windows.update delay, without double-counting shield events', async () => {
      const t0 = 1_700_000_000_000;
      await updateUserSettings({ api: { apiKey: 'sk-n04-race' } });
      await startFocus('编写 WXT 扩展单测', undefined, t0);

      // 1. Seed Tab 1 as a cached on_track work tab
      const githubUrl = 'https://github.com/wxt-dev/wxt';
      env.seedTab(1, githubUrl, 1, false);
      stubLlmVerdict('on_track', 'WXT 官方仓库');
      const onTrackRes = await evaluatePageCheck(
        1,
        {
          url: githubUrl,
          title: 'wxt-dev/wxt',
          pageType: 'content',
          snippet: 'Next-gen web extension framework',
        },
        t0 + 2_000,
      );
      expect(onTrackRes.layer).toBe('llm');

      // 2. User opens Tab 2 (off_track content page, non-portal-home) -> triggers Stage 1 Soft Nudge (nudgeCount is still 0 before user acts)
      const taobaoItemUrl = 'https://item.taobao.com/item.htm?id=888999';
      env.seedTab(2, taobaoItemUrl, 1, true);
      stubLlmVerdict('off_track', '网购商品详情与写单测无关');
      const softNudgeRes = await evaluatePageCheck(
        2,
        {
          url: taobaoItemUrl,
          title: '新款机械键盘商品详情',
          pageType: 'content',
          snippet: '限时秒杀好物推荐包邮',
        },
        t0 + 8_000,
      );
      expect(softNudgeRes.intervention).toBe('soft_nudge');
      expect((await getRuntimeState()).session?.nudgeCount).toBe(0);
      expect((await getRuntimeState()).session?.consecutiveOffTrackCount).toBe(1);

      // 3. Simulate realistic cross-tab activation race:
      // windows.update takes 75ms, and during that 75ms window Tab 1's onActivated check hits Layer 2 cache!
      let cacheHitRanDuringWindowFocus = false;
      const origWinUpdate = env.windowsApi.update.getMockImplementation()!;
      env.windowsApi.update.mockImplementationOnce(
        async (windowId: number, updateInfo: { focused?: boolean }) => {
          const cacheCheckPromise = evaluatePageCheck(
            1,
            {
              url: githubUrl,
              title: 'wxt-dev/wxt',
              pageType: 'content',
              snippet: 'Next-gen web extension framework',
            },
            t0 + 12_010,
          );
          await new Promise((resolve) => setTimeout(resolve, 75));
          const cacheCheckRes = await cacheCheckPromise;
          expect(cacheCheckRes.layer).toBe('cache');
          cacheHitRanDuringWindowFocus = true;
          return origWinUpdate(windowId, updateInfo);
        },
      );

      // User clicks Soft Nudge "回到正事" early (at +12s, before 30s countdown expires)
      const pullBackRes = await backToWork(
        2,
        { currentUrl: taobaoItemUrl },
        t0 + 12_000,
      );

      expect(cacheHitRanDuringWindowFocus).toBe(true);
      expect(pullBackRes.strategy).toBe('switch_to_on_track_tab');
      expect(pullBackRes.targetTabId).toBe(1);
      expect(pullBackRes.runtimeState.session?.nudgeCount).toBe(1);

      const stateAfterEarlyPullBack = await getRuntimeState();
      expect(stateAfterEarlyPullBack.session?.nudgeCount).toBe(1);
      expect(stateAfterEarlyPullBack.session?.consecutiveOffTrackCount).toBe(0);
      expect(
        stateAfterEarlyPullBack.session?.lastOffTrackNormalizedUrl,
      ).toBeUndefined();
      expect(
        stateAfterEarlyPullBack.session?.lastShieldCountedUrl,
      ).toBeUndefined();

      // 4. Verify NO double-counting when FullscreenShield has already incremented nudgeCount
      const weiboUrl = 'https://weibo.com/hot';
      env.seedTab(3, weiboUrl, 1, true);
      stubLlmVerdict('off_track', '刷微博热搜');
      await evaluatePageCheck(
        3,
        {
          url: weiboUrl,
          title: '微博热搜',
          pageType: 'content',
          snippet: '娱乐八卦榜单',
        },
        t0 + 20_000,
      );
      // 30s soft nudge expires -> escalates to FullscreenShield and increments nudgeCount from 1 to 2
      const shieldRes = await handleSoftNudgeExpired(
        3,
        { url: weiboUrl },
        t0 + 51_000,
      );
      expect(shieldRes.shouldShowShield).toBe(true);
      expect(shieldRes.runtimeState.session?.nudgeCount).toBe(2);

      // Clicking "回到正事" on FullscreenShield (with another 75ms windows.update + cache hit) keeps nudgeCount === 2!
      env.windowsApi.update.mockImplementationOnce(
        async (windowId: number, updateInfo: { focused?: boolean }) => {
          await evaluatePageCheck(
            1,
            {
              url: githubUrl,
              title: 'wxt-dev/wxt',
              pageType: 'content',
              snippet: 'Next-gen web extension framework',
            },
            t0 + 52_010,
          );
          await new Promise((resolve) => setTimeout(resolve, 75));
          return origWinUpdate(windowId, updateInfo);
        },
      );

      const shieldPullBack = await backToWork(
        3,
        { currentUrl: weiboUrl },
        t0 + 52_000,
      );
      expect(shieldPullBack.strategy).toBe('switch_to_on_track_tab');
      expect(shieldPullBack.runtimeState.session?.nudgeCount).toBe(2);
      expect((await getRuntimeState()).session?.nudgeCount).toBe(2);
    });
  });

  describe('[Phase 8.6] Initial on-track anchor registration on focus start', () => {
    it('registers normal origin page (Moodle via pill/shortcut/Popup) as initial on-track anchor so immediate New Tab -> YouTube switches back to Moodle & closes YouTube tab without premature CHECK_PAGE', async () => {
      const { dispatchBackgroundRequest } = await import(
        '../entrypoints/background'
      );

      const moodleUrl =
        'https://moodle.university.edu/course/view.php?id=101';
      const youtubeEntertainmentUrl =
        'https://www.youtube.com/watch?v=funnycat999';

      // Case A: Started from Content Script StatusPill on Moodle Tab 10
      env.seedTab(10, moodleUrl, 1, true);

      const startRes = (await dispatchBackgroundRequest(
        {
          type: 'START_FOCUS',
          payload: {
            intent: '看 Moodle 第 5 周课件',
            originSource: 'pill',
          },
        },
        {
          tab: { id: 10, url: moodleUrl, windowId: 1 } as chrome.tabs.Tab,
        } as chrome.runtime.MessageSender,
      )) as { runtimeState: Awaited<ReturnType<typeof getRuntimeState>> };

      // Anchor fields populated immediately; passedUrlCache & onTrackRefs MUST stay empty!
      expect(startRes.runtimeState.session?.lastOnTrackTabId).toBe(10);
      expect(startRes.runtimeState.session?.tabLastOnTrackUrl).toEqual({
        10: moodleUrl,
      });
      expect(
        startRes.runtimeState.session?.tabLastOnTrackAt?.[10],
      ).toEqual(expect.any(Number));
      expect(startRes.runtimeState.session?.passedUrlCache).toEqual({});
      expect(startRes.runtimeState.session?.onTrackRefs).toEqual([]);

      // Before any CHECK_PAGE runs on Moodle Tab 10, user immediately opens New Tab (Tab 20 with chrome://newtab in backStack!) -> YouTube
      env.seedTab(10, moodleUrl, 1, false);
      env.seedTab(20, youtubeEntertainmentUrl, 1, true, ['chrome://newtab']);

      stubLlmVerdict('off_track', '搞笑猫咪视频与看课件无关');
      await evaluatePageCheck(20, {
        url: youtubeEntertainmentUrl,
        title: 'Funny Cat Compilation - YouTube',
        pageType: 'content',
        snippet: '搞笑宠物合集娱乐视频',
      });

      // Clicking "回到正事" MUST switch back to Moodle Tab 10 & close YouTube Tab 20 (NOT goBack to chrome://newtab!)
      const pullBack = await backToWork(20, {
        currentUrl: youtubeEntertainmentUrl,
      });
      expect(pullBack.strategy).toBe('switch_to_on_track_tab');
      expect(pullBack.targetTabId).toBe(10);
      expect(pullBack.targetUrl).toBe(moodleUrl);
      expect(env.tabsApi.update).toHaveBeenCalledWith(10, { active: true });
      expect(env.tabsApi.remove).toHaveBeenCalledWith(20);
      expect(env.tabsApi.goBack).not.toHaveBeenCalled();

      // Case B: Started from Toolbar Popup (no sender.tab) while Moodle Tab 10 is the active tab in currentWindow
      env.seedTab(10, moodleUrl, 1, true);
      const popupStartRes = (await dispatchBackgroundRequest(
        {
          type: 'START_FOCUS',
          payload: {
            intent: '复习信号与系统 Lecture 5',
            originSource: 'popup',
          },
        },
        {} as chrome.runtime.MessageSender,
      )) as { runtimeState: Awaited<ReturnType<typeof getRuntimeState>> };

      expect(popupStartRes.runtimeState.session?.lastOnTrackTabId).toBe(10);
      expect(popupStartRes.runtimeState.session?.tabLastOnTrackUrl).toEqual({
        10: moodleUrl,
      });
      expect(popupStartRes.runtimeState.session?.passedUrlCache).toEqual({});
      expect(popupStartRes.runtimeState.session?.onTrackRefs).toEqual([]);
    });

    it('never registers high_risk_idle gate pages, portal homepages, infinite feeds, douyin/shorts immersive feeds, or Layer 1 privacy pages as initial on-track anchors', async () => {
      const t0 = 1_700_600_000_000;

      const ineligibleOrigins = [
        // 1. high_risk_idle forced gate (even on a content video URL or homepage)
        {
          tabId: 31,
          url: 'https://www.bilibili.com/',
          originSource: 'high_risk_idle' as const,
        },
        {
          tabId: 32,
          url: 'https://www.bilibili.com/video/BV1xx411c7mD',
          originSource: 'high_risk_idle' as const,
        },
        // 2. Portal homepages & infinite feeds (even when started from pill / shortcut / popup)
        {
          tabId: 33,
          url: 'https://www.bilibili.com/',
          originSource: 'pill' as const,
        },
        {
          tabId: 34,
          url: 'https://x.com/home',
          originSource: 'popup' as const,
        },
        {
          tabId: 35,
          url: 'https://www.xiaohongshu.com/explore',
          originSource: 'shortcut' as const,
        },
        // 3. Immersive feeds (douyin.com homepage & video page, YouTube Shorts)
        {
          tabId: 36,
          url: 'https://www.douyin.com/',
          originSource: 'popup' as const,
        },
        {
          tabId: 37,
          url: 'https://www.douyin.com/video/7300001',
          originSource: 'pill' as const,
        },
        {
          tabId: 38,
          url: 'https://www.youtube.com/shorts/abc123xyz',
          originSource: 'pill' as const,
        },
        // 4. Layer 1 privacy pages & non-http extension/browser pages
        {
          tabId: 39,
          url: 'http://localhost:3000/workspace',
          originSource: 'popup' as const,
        },
        {
          tabId: 40,
          url: 'https://mail.google.com/mail/u/0/#inbox',
          originSource: 'popup' as const,
        },
        {
          tabId: 41,
          url: 'chrome://newtab',
          originSource: 'popup' as const,
        },
      ];

      for (const origin of ineligibleOrigins) {
        const state = await startFocus('查技术文档', undefined, t0, origin);
        expect(state.session?.lastOnTrackTabId).toBeUndefined();
        expect(state.session?.tabLastOnTrackUrl).toEqual({});
        expect(state.session?.tabLastOnTrackAt).toBeUndefined();
      }
    });
  });
});
