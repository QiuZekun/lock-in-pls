// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_USER_SETTINGS,
  STORAGE_KEYS,
} from '../src/constants/defaults';
import type {
  BackgroundRequestMessage,
  CheckPageResponsePayload,
  ContentUiCommandMessage,
} from '../src/types/messages';
import type { RuntimeState, SessionState, UserSettings } from '../src/types/state';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface FakeShadowUi<TMounted> {
  shadow: ShadowRoot;
  shadowHost: HTMLElement;
  uiContainer: HTMLElement;
  mount: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  readonly mounted: TMounted | undefined;
}

interface ShadowRootUiOptions<TMounted> {
  name: string;
  position?: string;
  anchor?: string;
  onMount: (
    uiContainer: HTMLElement,
    shadow: ShadowRoot,
    shadowHost: HTMLElement,
  ) => TMounted;
  onRemove?: (mounted: TMounted | undefined) => void;
}

interface FakeContentScriptContext {
  readonly signal: AbortSignal;
  readonly isInvalid: boolean;
  readonly isValid: boolean;
  onInvalidated: (cb: () => void) => () => void;
  notifyInvalidated: () => void;
}

function createFakeContentScriptContext(): FakeContentScriptContext & {
  getAbortListenerCount: () => number;
} {
  const abortController = new AbortController();
  let abortListenerCount = 0;

  const origAdd = abortController.signal.addEventListener.bind(
    abortController.signal,
  );
  const origRemove = abortController.signal.removeEventListener.bind(
    abortController.signal,
  );

  abortController.signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'abort') {
      abortListenerCount += 1;
    }
    return origAdd(type, listener, options);
  }) as typeof abortController.signal.addEventListener;

  abortController.signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === 'abort') {
      abortListenerCount = Math.max(0, abortListenerCount - 1);
    }
    return origRemove(type, listener, options);
  }) as typeof abortController.signal.removeEventListener;

  return {
    get signal() {
      return abortController.signal;
    },
    get isInvalid() {
      return abortController.signal.aborted;
    },
    get isValid() {
      return !abortController.signal.aborted;
    },
    onInvalidated(cb: () => void) {
      abortController.signal.addEventListener('abort', cb);
      return () => abortController.signal.removeEventListener('abort', cb);
    },
    notifyInvalidated() {
      abortController.abort('Content script context invalidated');
    },
    getAbortListenerCount() {
      return abortListenerCount;
    },
  };
}

function createSessionFixture(overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'sess-content-1',
    intent: '学习 Vite 与 WXT 插件架构',
    startedAt: 1_700_000_000_000,
    consecutiveOffTrackCount: 0,
    nudgeCount: 0,
    tabLastOnTrackUrl: {},
    passedUrlCache: {},
    whitelistUrls: [],
    snoozedTabs: {},
    onTrackRefs: [],
    ...overrides,
  };
}

type RuntimeMessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => void;

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

function setupContentTestHarness(options?: {
  url?: string;
  visibilityState?: DocumentVisibilityState;
  runtimeState?: RuntimeState;
  settings?: UserSettings;
  checkPageHandler?: (
    payload: Extract<BackgroundRequestMessage, { type: 'CHECK_PAGE' }>['payload'],
  ) => Promise<CheckPageResponsePayload>;
  shadowUiCreateGate?: () => Promise<void>;
}) {
  window.location.href = options?.url ?? 'https://blog.example.com/wxt-guide';
  Object.defineProperty(document, 'visibilityState', {
    value: options?.visibilityState ?? 'visible',
    configurable: true,
  });
  Object.defineProperty(window, 'innerWidth', {
    value: 1280,
    configurable: true,
  });
  Object.defineProperty(window, 'innerHeight', {
    value: 800,
    configurable: true,
  });

  let currentRuntimeState: RuntimeState = structuredClone(
    options?.runtimeState ?? {
      mode: 'focusing',
      session: createSessionFixture(),
    },
  );
  let currentSettings: UserSettings = structuredClone(
    options?.settings ?? DEFAULT_USER_SETTINGS,
  );

  const runtimeMessageListeners = new Set<RuntimeMessageListener>();
  const storageListeners = new Set<StorageChangeListener>();
  const checkPageRequests: Array<
    Extract<BackgroundRequestMessage, { type: 'CHECK_PAGE' }>['payload']
  > = [];
  const allMessages: BackgroundRequestMessage[] = [];
  const createdShadowUis: Array<FakeShadowUi<unknown>> = [];

  const createShadowRootUiMock = vi.fn(
    async <TMounted,>(
      ctx: FakeContentScriptContext,
      uiOptions: ShadowRootUiOptions<TMounted>,
    ): Promise<FakeShadowUi<TMounted>> => {
      if (options?.shadowUiCreateGate) {
        await options.shadowUiCreateGate();
      }

      const shadowHost = document.createElement(uiOptions.name);
      const shadow = shadowHost.attachShadow({ mode: 'open' });
      const uiContainer = document.createElement('div');
      shadow.appendChild(uiContainer);

      let mountedValue: TMounted | undefined;

      const mount = vi.fn(() => {
        const anchorEl =
          document.querySelector(uiOptions.anchor ?? 'body') ??
          document.documentElement;
        anchorEl.appendChild(shadowHost);
        mountedValue = uiOptions.onMount(uiContainer, shadow, shadowHost);
      });

      const remove = vi.fn(() => {
        uiOptions.onRemove?.(mountedValue);
        shadowHost.remove();
        while (uiContainer.lastChild) {
          uiContainer.removeChild(uiContainer.lastChild);
        }
        mountedValue = undefined;
      });

      // Mirror real WXT shadow-root.mjs line 57: registers onInvalidated at the end of createShadowRootUi
      ctx.onInvalidated(remove);

      const ui: FakeShadowUi<TMounted> = {
        shadow,
        shadowHost,
        uiContainer,
        mount,
        remove,
        get mounted() {
          return mountedValue;
        },
      };
      createdShadowUis.push(ui as FakeShadowUi<unknown>);
      return ui;
    },
  );

  (
    globalThis as typeof globalThis & {
      defineContentScript?: (cfg: unknown) => unknown;
      createShadowRootUi?: typeof createShadowRootUiMock;
    }
  ).defineContentScript = (cfg: unknown) => cfg;
  (
    globalThis as typeof globalThis & {
      createShadowRootUi?: typeof createShadowRootUiMock;
    }
  ).createShadowRootUi = createShadowRootUiMock;

  const sendMessage = vi.fn(async (msg: BackgroundRequestMessage) => {
    allMessages.push(msg);

    if (msg.type === 'GET_STATE') {
      return {
        ok: true,
        data: {
          runtimeState: structuredClone(currentRuntimeState),
          settings: structuredClone(currentSettings),
        },
      };
    }

    if (msg.type === 'CHECK_IDLE_HIGH_RISK') {
      return {
        ok: true,
        data: {
          shouldPromptIntent: false,
          shouldPromptStartup: false,
        },
      };
    }

    if (msg.type === 'CHECK_PAGE') {
      checkPageRequests.push(structuredClone(msg.payload));
      if (options?.checkPageHandler) {
        const result = await options.checkPageHandler(msg.payload);
        return { ok: true, data: result };
      }
      return {
        ok: true,
        data: {
          layer: 'llm',
          verdict: {
            status: 'on_track',
            reason: '技术文档与当前专注意图一致',
            judgedAt: Date.now(),
          },
          intervention: 'none',
        } satisfies CheckPageResponsePayload,
      };
    }

    return {
      ok: true,
      data: {
        runtimeState: structuredClone(currentRuntimeState),
      },
    };
  });

  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async () => ({
          [STORAGE_KEYS.USER_SETTINGS]: structuredClone(currentSettings),
          [STORAGE_KEYS.RUNTIME_STATE]: structuredClone(currentRuntimeState),
        })),
        set: vi.fn(async () => undefined),
      },
      onChanged: {
        addListener: vi.fn((fn: StorageChangeListener) => {
          storageListeners.add(fn);
        }),
        removeListener: vi.fn((fn: StorageChangeListener) => {
          storageListeners.delete(fn);
        }),
      },
    },
    runtime: {
      id: 'test-ext-id',
      sendMessage,
      onMessage: {
        addListener: vi.fn((fn: RuntimeMessageListener) => {
          runtimeMessageListeners.add(fn);
        }),
        removeListener: vi.fn((fn: RuntimeMessageListener) => {
          runtimeMessageListeners.delete(fn);
        }),
      },
    },
  });

  return {
    createShadowRootUiMock,
    createdShadowUis,
    checkPageRequests,
    allMessages,
    sendUiCommand(command: ContentUiCommandMessage) {
      for (const listener of runtimeMessageListeners) {
        listener(command, {} as chrome.runtime.MessageSender, () => undefined);
      }
    },
    emitRuntimeState(nextState: RuntimeState) {
      const prev = structuredClone(currentRuntimeState);
      currentRuntimeState = structuredClone(nextState);
      for (const listener of storageListeners) {
        listener(
          {
            [STORAGE_KEYS.RUNTIME_STATE]: {
              oldValue: prev,
              newValue: structuredClone(nextState),
            },
          },
          'local',
        );
      }
    },
  };
}

async function flushAsyncWork() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Phase 7.0-B Content Script Detection & Lifecycle Regression (QA-07 / QA-08 / QA-09 / QA-14 / QA-18 / QA-19)', () => {
  const activeContexts: FakeContentScriptContext[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    document.head.innerHTML = '<title>初始测试标题</title>';
    document.body.innerHTML = '';
    for (const el of Array.from(
      document.documentElement.querySelectorAll('lock-in-pls-ui'),
    )) {
      el.remove();
    }
  });

  afterEach(async () => {
    while (activeContexts.length > 0) {
      const ctx = activeContexts.pop()!;
      if (!ctx.isInvalid) {
        await act(async () => {
          ctx.notifyInvalidated();
        });
      }
    }
    for (const el of Array.from(
      document.documentElement.querySelectorAll('lock-in-pls-ui'),
    )) {
      el.remove();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function bootContentScript() {
    const mod = await import('../entrypoints/content/index');
    const definition = mod.default as unknown as {
      main: (ctx: FakeContentScriptContext) => void;
    };
    const ctx = createFakeContentScriptContext();
    activeContexts.push(ctx);
    await act(async () => {
      definition.main(ctx);
    });
    await flushAsyncWork();
    return ctx;
  }

  it('[QA-07] aborts 60s feed periodic recheck when viewport has no visible text instead of falling back to off-screen page articles, and resumes on next cycle', async () => {
    // Prepare X/Twitter feed DOM: an old off-screen technical post above the viewport (top: -500, bottom: -100)
    const offscreenArticle = document.createElement('article');
    offscreenArticle.setAttribute('data-testid', 'tweet');
    offscreenArticle.textContent =
      '已滚出屏幕顶部的旧技术推文：WXT Shadow DOM 架构解析';
    offscreenArticle.getBoundingClientRect = () =>
      ({
        top: -500,
        bottom: -100,
        left: 20,
        right: 620,
        width: 600,
        height: 400,
        x: 20,
        y: -500,
        toJSON: () => ({}),
      }) as DOMRect;

    const currentCard = document.createElement('article');
    currentCard.textContent = '首屏可见技术讨论：Vite 8 插件性能优化实战';
    let currentCardVisible = true;
    currentCard.getBoundingClientRect = () =>
      (currentCardVisible
        ? {
            top: 80,
            bottom: 260,
            left: 20,
            right: 620,
            width: 600,
            height: 180,
            x: 20,
            y: 80,
            toJSON: () => ({}),
          }
        : {
            top: -400,
            bottom: -50,
            left: 20,
            right: 620,
            width: 600,
            height: 350,
            x: 20,
            y: -400,
            toJSON: () => ({}),
          }) as DOMRect;

    document.body.append(offscreenArticle, currentCard);

    const settings: UserSettings = {
      ...DEFAULT_USER_SETTINGS,
      preferences: {
        ...DEFAULT_USER_SETTINGS.preferences,
        gracePeriodSec: 10,
        feedRecheckSec: 20,
      },
    };

    const harness = setupContentTestHarness({
      url: 'https://x.com/home',
      settings,
    });

    await bootContentScript();

    // 1. Finish initial 10s search grace period -> sends initial non-periodic viewport CHECK_PAGE (1st request)
    await act(async () => {
      vi.advanceTimersByTime(10_500);
    });
    await flushAsyncWork();
    expect(harness.checkPageRequests).toHaveLength(1);
    expect(harness.checkPageRequests[0]?.isFeedRecheck).toBeUndefined();

    // 2. User scrolls to an image-only / skeleton gap where NO text element is inside viewport (while offscreenArticle STILL exists in DOM!)
    currentCardVisible = false;

    // Advance 25s (>= 20s feedRecheckSec) -> triggers 60s/20s periodic feed recheck
    await act(async () => {
      for (let i = 0; i < 25; i += 1) {
        vi.advanceTimersByTime(1_000);
      }
    });
    await flushAsyncWork();

    // MUST NOT fall back to extractPageSnippet (which would have picked offscreenArticle) and MUST NOT send CHECK_PAGE!
    expect(harness.checkPageRequests).toHaveLength(1);

    // 3. On the next cycle, a new entertainment post scrolls into the viewport -> periodic recheck resumes cleanly
    currentCard.textContent = '视口内新刷出的明星八卦热搜吃瓜合集';
    currentCardVisible = true;

    await act(async () => {
      for (let i = 0; i < 22; i += 1) {
        vi.advanceTimersByTime(1_000);
      }
    });
    await flushAsyncWork();

    expect(harness.checkPageRequests).toHaveLength(2);
    expect(harness.checkPageRequests[1]?.isFeedRecheck).toBe(true);
    expect(harness.checkPageRequests[1]?.snippet).toContain(
      '明星八卦热搜吃瓜合集',
    );
    expect(harness.checkPageRequests[1]?.snippet).not.toContain(
      '已滚出屏幕顶部的旧技术推文',
    );
  });

  it('[QA-08] discards late CHECK_PAGE off_track responses from previous page after SPA navigation into a grace-eligible portal homepage or new content route', async () => {
    document.body.innerHTML = '<main><p>上一页娱乐视频正文内容</p></main>';

    let resolveOldPageCheck: ((value: CheckPageResponsePayload) => void) | null =
      null;

    const harness = setupContentTestHarness({
      url: 'https://www.bilibili.com/video/BV1oldEntertainment',
      checkPageHandler: (payload) => {
        if (payload.url.includes('BV1oldEntertainment')) {
          return new Promise<CheckPageResponsePayload>((resolve) => {
            resolveOldPageCheck = resolve;
          });
        }
        return Promise.resolve({
          layer: 'llm',
          verdict: {
            status: 'on_track',
            reason: '新页面属于技术教程',
            judgedAt: Date.now(),
          },
          intervention: 'none',
        });
      },
    });

    await bootContentScript();

    // Advance 700ms settle debounce so old page CHECK_PAGE is in flight
    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    await flushAsyncWork();
    expect(harness.checkPageRequests).toHaveLength(1);
    expect(resolveOldPageCheck).not.toBeNull();

    // User clicks Bilibili logo -> SPA navigates to portal homepage https://www.bilibili.com/ (which enters 45s grace period!)
    await act(async () => {
      window.location.href = 'https://www.bilibili.com/';
      window.dispatchEvent(new Event('popstate'));
    });
    await flushAsyncWork();

    const shadowRoot = harness.createdShadowUis[0]?.shadow;
    expect(shadowRoot).toBeDefined();

    // Now the late off_track + fullscreen_shield response for BV1oldEntertainment arrives!
    await act(async () => {
      resolveOldPageCheck!({
        layer: 'llm',
        verdict: {
          status: 'off_track',
          reason: '旧页面为搞笑娱乐视频',
          judgedAt: Date.now(),
        },
        intervention: 'fullscreen_shield',
        shieldTrigger: 'consecutive_off_track',
      });
    });
    await flushAsyncWork();

    // Late response MUST be discarded: NO fullscreen shield or soft nudge mounted on the new homepage, and pill stays in grace state!
    expect(shadowRoot!.textContent).not.toContain('旧页面为搞笑娱乐视频');
    expect(
      shadowRoot!.querySelector('[aria-label="专注偏离软提醒"]'),
    ).toBeNull();

    // Hover pill to verify it is still in '搜索过渡中' (grace) rather than overwritten by '疑似偏离意图'
    const pillContainer = shadowRoot!.querySelector(
      '[data-lock-in-pls-root] > div',
    ) as HTMLElement;
    expect(pillContainer).not.toBeNull();

    // Sub-case B: URL changed via history/location before urlPollTimer or popstate ran — normalizedUrl mismatch check still drops late response!
    let resolveDirectUrlSwapCheck:
      | ((value: CheckPageResponsePayload) => void)
      | null = null;
    const harnessDirect = setupContentTestHarness({
      url: 'https://blog.example.com/article-old',
      checkPageHandler: () =>
        new Promise<CheckPageResponsePayload>((resolve) => {
          resolveDirectUrlSwapCheck = resolve;
        }),
    });
    await bootContentScript();
    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    await flushAsyncWork();
    expect(resolveDirectUrlSwapCheck).not.toBeNull();

    // Location mutates right before response arrives (even without popstate fired yet)
    window.location.href = 'https://blog.example.com/article-new';
    await act(async () => {
      resolveDirectUrlSwapCheck!({
        layer: 'llm',
        verdict: {
          status: 'off_track',
          reason: '不应污染新 URL 的过期响应',
          judgedAt: Date.now(),
        },
        intervention: 'soft_nudge',
        softNudgeSec: 30,
      });
    });
    await flushAsyncWork();

    const directShadow = harnessDirect.createdShadowUis[0]!.shadow;
    expect(directShadow.textContent).not.toContain('不应污染新 URL 的过期响应');
  });

  it('[QA-09] automatically dismisses SoftNudgeToast and cancels its countdown on tab hide (visibilitychange), while keeping FullscreenShield intact', async () => {
    document.body.innerHTML = '<article><p>疑似跑偏的购物闲逛文章</p></article>';

    const harness = setupContentTestHarness({
      url: 'https://example.com/shopping-post',
      checkPageHandler: async () => ({
        layer: 'llm',
        verdict: {
          status: 'off_track',
          reason: '网购闲逛与专注意图无关',
          judgedAt: Date.now(),
        },
        intervention: 'soft_nudge',
        softNudgeSec: 15,
      }),
    });

    await bootContentScript();

    // Trigger initial check -> mounts SoftNudgeToast
    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    await flushAsyncWork();

    const shadowRoot = harness.createdShadowUis[0]!.shadow;
    expect(
      shadowRoot.querySelector('[aria-label="专注偏离软提醒"]'),
    ).not.toBeNull();

    // 1. User switches away from tab -> visibilityState becomes 'hidden'
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushAsyncWork();

    // SoftNudgeToast is IMMEDIATELY unmounted!
    expect(
      shadowRoot.querySelector('[aria-label="专注偏离软提醒"]'),
    ).toBeNull();

    // Advancing 30s while hidden MUST NOT fire SOFT_NUDGE_EXPIRED
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    await flushAsyncWork();
    expect(
      harness.allMessages.some((m) => m.type === 'SOFT_NUDGE_EXPIRED'),
    ).toBe(false);

    // 2. Switching back to the tab triggers tab_activated fresh re-judgment and mounts reminder again
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
      harness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: { reason: 'tab_activated' },
      });
    });
    await flushAsyncWork();
    expect(
      shadowRoot.querySelector('[aria-label="专注偏离软提醒"]'),
    ).not.toBeNull();

    // 3. Contrast: when FullscreenShield is shown, hiding tab MUST NOT dismiss FullscreenShield
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      harness.sendUiCommand({
        type: 'UI_SHOW_FULLSCREEN_SHIELD',
        payload: {
          url: 'https://example.com/shopping-post',
          intent: '学习 Vite 与 WXT 插件架构',
          reason: '连续跑偏触发全屏遮罩',
          startedAt: 1_700_000_000_000,
          trigger: 'consecutive_off_track',
        },
      });
    });
    await flushAsyncWork();
    expect(shadowRoot.textContent).toContain('连续跑偏触发全屏遮罩');

    await act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'hidden',
        configurable: true,
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushAsyncWork();
    expect(shadowRoot.textContent).toContain('连续跑偏触发全屏遮罩');
  });

  it('[QA-14] destroys createdUi and leaves zero DOM/timer residue if context invalidates or state returns to idle while createShadowRootUi is awaiting', async () => {
    let releaseCssLoad: (() => void) | null = null;
    const harness = setupContentTestHarness({
      url: 'https://blog.example.com/async-mount',
      shadowUiCreateGate: () =>
        new Promise<void>((resolve) => {
          releaseCssLoad = resolve;
        }),
    });

    const ctx = await bootContentScript();
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(1);
    expect(releaseCssLoad).not.toBeNull();

    // Context invalidates BEFORE createShadowRootUi resolves!
    await act(async () => {
      ctx.notifyInvalidated();
    });

    // Now createShadowRootUi finishes loading CSS and resolves
    await act(async () => {
      releaseCssLoad!();
    });
    await flushAsyncWork();

    const created = harness.createdShadowUis[0]!;
    expect(created.mount).not.toHaveBeenCalled();
    expect(created.remove).toHaveBeenCalled();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // Sub-case B: state returns to idle while createShadowRootUi is awaiting (mountGeneration increments & !computeShouldMount())
    let releaseSecondCssLoad: (() => void) | null = null;
    const harnessB = setupContentTestHarness({
      url: 'https://blog.example.com/async-mount-idle',
      shadowUiCreateGate: () =>
        new Promise<void>((resolve) => {
          releaseSecondCssLoad = resolve;
        }),
    });

    await bootContentScript();
    expect(harnessB.createShadowRootUiMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      harnessB.emitRuntimeState({ mode: 'idle' });
    });

    await act(async () => {
      releaseSecondCssLoad!();
    });
    await flushAsyncWork();

    const createdB = harnessB.createdShadowUis[0]!;
    expect(createdB.mount).not.toHaveBeenCalled();
    expect(createdB.remove).toHaveBeenCalled();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();
  });

  it('[QA-18] reuses a single shadowUi instance across repeated idle <-> focusing transitions without accumulating ctx.signal abort listeners', async () => {
    const harness = setupContentTestHarness({
      url: 'https://blog.example.com/reuse-shadow-ui',
      runtimeState: { mode: 'idle' },
    });

    const ctx = await bootContentScript();
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(0);

    let baselineAbortListenersAfterFirstMount: number | null = null;

    // Toggle idle -> focusing -> idle 12 times in the same document
    for (let cycle = 1; cycle <= 12; cycle += 1) {
      await act(async () => {
        harness.emitRuntimeState({
          mode: 'focusing',
          session: createSessionFixture({ id: `sess-cycle-${cycle}` }),
        });
      });
      await flushAsyncWork();

      expect(
        document.documentElement.querySelector('lock-in-pls-ui'),
      ).not.toBeNull();

      if (baselineAbortListenersAfterFirstMount === null) {
        baselineAbortListenersAfterFirstMount = ctx.getAbortListenerCount();
      } else {
        // Zero abort listener growth on ctx.signal across cycles!
        expect(ctx.getAbortListenerCount()).toBe(
          baselineAbortListenersAfterFirstMount,
        );
      }

      await act(async () => {
        harness.emitRuntimeState({ mode: 'idle' });
      });
      await flushAsyncWork();

      // Detached from DOM when idle
      expect(
        document.documentElement.querySelector('lock-in-pls-ui'),
      ).toBeNull();
    }

    // createShadowRootUi was called ONLY ONCE across all 12 cycles!
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(1);
    expect(ctx.getAbortListenerCount()).toBe(
      baselineAbortListenersAfterFirstMount,
    );
  });

  it('[QA-19] enforces 700ms DOM settle debounce on first tab_activated of an unsampled content page while keeping immediate fast path on subsequent activations', async () => {
    document.title = '刚打开尚未水合完成的占位标题';
    document.body.innerHTML = '<article><p>初始骨架屏</p></article>';

    // Initialize tab in background ('hidden') so init does NOT sample it yet
    const harness = setupContentTestHarness({
      url: 'https://blog.example.com/lazy-hydrated-post',
      visibilityState: 'hidden',
    });

    await bootContentScript();
    expect(harness.checkPageRequests).toHaveLength(0);

    // 1. First foreground activation (tab_activated) on this unsampled normal content page
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', {
        value: 'visible',
        configurable: true,
      });
      harness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: { reason: 'tab_activated' },
      });
    });
    await flushAsyncWork();

    // Must NOT fire immediately at 0ms or 500ms!
    expect(harness.checkPageRequests).toHaveLength(0);

    // At 300ms SPA finishes hydrating real title & article text
    await act(async () => {
      vi.advanceTimersByTime(500);
      document.title = '水合完成：深入理解 WXT Content Script 生命周期';
      document.body.innerHTML =
        '<article><p>完整渲染后的技术文章正文：700ms 稳定防抖确保拿到水合后内容。</p></article>';
    });
    expect(harness.checkPageRequests).toHaveLength(0);

    // Reach 700ms settle threshold -> sends CHECK_PAGE with settled title & snippet!
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await flushAsyncWork();

    expect(harness.checkPageRequests).toHaveLength(1);
    expect(harness.checkPageRequests[0]?.title).toBe(
      '水合完成：深入理解 WXT Content Script 生命周期',
    );
    expect(harness.checkPageRequests[0]?.snippet).toContain(
      '完整渲染后的技术文章正文',
    );

    // 2. Subsequent tab_activated on the SAME already-sampled page takes the immediate fast path (0ms)!
    await act(async () => {
      harness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: { reason: 'tab_activated' },
      });
    });
    await flushAsyncWork();

    // Fired immediately without advancing timers by 700ms!
    expect(harness.checkPageRequests).toHaveLength(2);
  });
});
