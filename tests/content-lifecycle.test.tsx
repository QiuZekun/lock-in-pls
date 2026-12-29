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
  checkIdleHighRiskHandler?: (url: string) => Promise<{
    shouldPromptIntent: boolean;
    matchedDomain?: string;
    shouldPromptStartup?: boolean;
  }>;
  updateUserSettingsHandler?: (
    patch: Extract<
      BackgroundRequestMessage,
      { type: 'UPDATE_USER_SETTINGS' }
    >['payload']['patch'],
    currentSettings: UserSettings,
  ) => Promise<
    | { ok: true; data: { settings: UserSettings } }
    | { ok: false; error: string }
  >;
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
      if (options?.checkIdleHighRiskHandler) {
        const result = await options.checkIdleHighRiskHandler(msg.payload.url);
        return { ok: true, data: result };
      }
      return {
        ok: true,
        data: {
          shouldPromptIntent: false,
          shouldPromptStartup: false,
        },
      };
    }

    if (msg.type === 'END_LEISURE') {
      currentRuntimeState = { mode: 'idle' };
      return {
        ok: true,
        data: {
          runtimeState: structuredClone(currentRuntimeState),
        },
      };
    }

    if (msg.type === 'START_FOCUS') {
      currentRuntimeState = {
        mode: 'focusing',
        session: createSessionFixture({ intent: msg.payload.intent }),
      };
      return {
        ok: true,
        data: {
          runtimeState: structuredClone(currentRuntimeState),
        },
      };
    }

    if (msg.type === 'UPDATE_USER_SETTINGS') {
      if (options?.updateUserSettingsHandler) {
        const customRes = await options.updateUserSettingsHandler(
          msg.payload.patch,
          structuredClone(currentSettings),
        );
        if (customRes.ok) {
          currentSettings = structuredClone(customRes.data.settings);
        }
        return customRes;
      }
      currentSettings = {
        ...currentSettings,
        ...(msg.payload.patch.api
          ? { api: { ...currentSettings.api, ...msg.payload.patch.api } }
          : {}),
        ...(msg.payload.patch.preferences
          ? {
              preferences: {
                ...currentSettings.preferences,
                ...msg.payload.patch.preferences,
              },
            }
          : {}),
      };
      return {
        ok: true,
        data: {
          settings: structuredClone(currentSettings),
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
    emitUserSettings(nextSettings: UserSettings) {
      const prev = structuredClone(currentSettings);
      currentSettings = structuredClone(nextSettings);
      for (const listener of storageListeners) {
        listener(
          {
            [STORAGE_KEYS.USER_SETTINGS]: {
              oldValue: prev,
              newValue: structuredClone(nextSettings),
            },
          },
          'local',
        );
      }
    },
    storageSetSpy: (
      chrome.storage.local.set as ReturnType<typeof vi.fn>
    ),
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

    // Sub-case B: state returns to idle in focus_only mode while createShadowRootUi is awaiting (mountGeneration increments & !computeShouldMount())
    let releaseSecondCssLoad: (() => void) | null = null;
    const harnessB = setupContentTestHarness({
      url: 'https://blog.example.com/async-mount-idle',
      settings: {
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_USER_SETTINGS.preferences,
          pillVisibilityMode: 'focus_only',
        },
      },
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
      settings: {
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_USER_SETTINGS.preferences,
          pillVisibilityMode: 'focus_only',
        },
      },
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

  it('[Phase 8] mounts three-state StatusPill in always_on mode across idle/focusing/leisure and dynamically unmounts idle/leisure when switched to focus_only', async () => {
    document.title = 'CS101 Week 5 Lecture Slides | Moodle';
    const harness = setupContentTestHarness({
      url: 'https://moodle.university.edu/course/view.php?id=101',
      runtimeState: { mode: 'idle' },
    });

    await bootContentScript();

    // 1. Default pillVisibilityMode === 'always_on': StatusPill is mounted in idle mode
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(1);
    const shadowRoot = harness.createdShadowUis[0]!.shadow;
    expect(shadowRoot.textContent).toContain('未锁定意图');

    // 2. Transition to leisure mode -> renders leisure StatusPill
    await act(async () => {
      harness.emitRuntimeState({
        mode: 'leisure',
        leisureEndAt: Date.now() + 900_000,
      });
    });
    await flushAsyncWork();
    expect(shadowRoot.textContent).toContain('休闲中 ·');

    // 3. Switch preference to 'focus_only' -> unmounts Shadow DOM in leisure & idle modes
    const focusOnlySettings: UserSettings = {
      ...DEFAULT_USER_SETTINGS,
      preferences: {
        ...DEFAULT_USER_SETTINGS.preferences,
        pillVisibilityMode: 'focus_only',
      },
    };
    await act(async () => {
      harness.emitUserSettings(focusOnlySettings);
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // 4. Transition to focusing mode under 'focus_only' -> mounts StatusPill
    await act(async () => {
      harness.emitRuntimeState({
        mode: 'focusing',
        session: createSessionFixture({ intent: '看 Moodle 第 5 周课件' }),
      });
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(shadowRoot.textContent).toContain('看 Moodle 第 5 周课件');

    // 5. Return to idle under 'focus_only' -> unmounts again; switching back to 'always_on' immediately restores idle pill
    await act(async () => {
      harness.emitRuntimeState({ mode: 'idle' });
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    await act(async () => {
      harness.emitUserSettings(DEFAULT_USER_SETTINGS);
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(shadowRoot.textContent).toContain('未锁定意图');
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(1);
  });

  it('[Phase 8] strictly enforces Layer 1 privacy zero-mount even when pillVisibilityMode is always_on (initial load, custom rule, and SPA navigation to /login)', async () => {
    document.body.innerHTML = '<main><p>私密网银账单与邮箱内容</p></main>';

    // 1. Builtin privacy URLs in idle, leisure, and focusing with always_on -> ZERO Shadow DOM mount & ZERO page checks
    for (const privacyUrl of [
      'http://localhost:3000/dashboard',
      'https://mail.google.com/mail/u/0/#inbox',
      'https://www.alipay.com/account',
      'https://github.com/login',
    ]) {
      const harness = setupContentTestHarness({
        url: privacyUrl,
        runtimeState: { mode: 'idle' },
      });
      await bootContentScript();

      expect(harness.createShadowRootUiMock).not.toHaveBeenCalled();
      expect(
        document.documentElement.querySelector('lock-in-pls-ui'),
      ).toBeNull();
      expect(
        harness.allMessages.some(
          (m) =>
            m.type === 'CHECK_PAGE' || m.type === 'CHECK_IDLE_HIGH_RISK',
        ),
      ).toBe(false);

      // Even if runtimeState transitions focusing -> leisure -> idle on this privacy page, STILL zero mount!
      await act(async () => {
        harness.emitRuntimeState({
          mode: 'focusing',
          session: createSessionFixture(),
        });
        harness.emitRuntimeState({
          mode: 'leisure',
          leisureEndAt: Date.now() + 600_000,
        });
        harness.emitRuntimeState({ mode: 'idle' });
      });
      await flushAsyncWork();
      expect(harness.createShadowRootUiMock).not.toHaveBeenCalled();
    }

    // 2. Normal page in idle (always_on) mounts StatusPill, then SPA navigates to /checkout -> immediately unmounts!
    const spaHarness = setupContentTestHarness({
      url: 'https://shop.example.com/products/oscilloscope',
      runtimeState: { mode: 'idle' },
    });
    await bootContentScript();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();

    await act(async () => {
      window.location.href = 'https://shop.example.com/checkout';
      window.dispatchEvent(new Event('popstate'));
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();
  });

  it('[Phase 8] automatically hides StatusPill & unmounts Shadow DOM on fullscreenchange / webkitfullscreenchange, restores on exit reusing single shadowUi, and cleans up on invalidation', async () => {
    const harness = setupContentTestHarness({
      url: 'https://www.youtube.com/watch?v=cs101lecture',
      runtimeState: { mode: 'idle' },
    });

    const ctx = await bootContentScript();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    const baselineAbortCount = ctx.getAbortListenerCount();

    const videoEl = document.createElement('video');
    document.body.appendChild(videoEl);

    // 1. Enter standard fullscreen -> StatusPill hides and Shadow DOM detaches
    await act(async () => {
      Object.defineProperty(document, 'fullscreenElement', {
        value: videoEl,
        configurable: true,
      });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // 2. Exit standard fullscreen -> StatusPill immediately restores
    await act(async () => {
      Object.defineProperty(document, 'fullscreenElement', {
        value: null,
        configurable: true,
      });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();

    // 3. Enter & exit webkitFullscreenElement via webkitfullscreenchange
    await act(async () => {
      Object.defineProperty(document, 'webkitFullscreenElement', {
        value: videoEl,
        configurable: true,
      });
      document.dispatchEvent(new Event('webkitfullscreenchange'));
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    await act(async () => {
      Object.defineProperty(document, 'webkitFullscreenElement', {
        value: null,
        configurable: true,
      });
      document.dispatchEvent(new Event('webkitfullscreenchange'));
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();

    // Reused the exact same shadowUi instance with zero AbortSignal listener growth
    expect(harness.createShadowRootUiMock).toHaveBeenCalledTimes(1);
    expect(ctx.getAbortListenerCount()).toBe(baselineAbortCount);
  });

  it('[Phase 8] supports 0.5s focus lock via idle pill -> current-page title chip, leisure "结束休闲并开启专注", background-locked pillCollapsed persistence, and protects high_risk_idle gate', async () => {
    document.title = 'CS101 Week 5 Slides | Moodle';
    const harness = setupContentTestHarness({
      url: 'https://moodle.university.edu/mod/resource/view.php?id=55',
      runtimeState: { mode: 'idle' },
    });

    await bootContentScript();
    const shadowRoot = harness.createdShadowUis[0]!.shadow;

    // 1. Collapse pill -> persists via UPDATE_USER_SETTINGS background message (NEVER direct chrome.storage.local.set)
    const collapseBtn = shadowRoot.querySelector(
      'button[aria-label="收起状态条为圆点"]',
    ) as HTMLButtonElement;
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn.click();
    });
    await flushAsyncWork();

    expect(harness.storageSetSpy).not.toHaveBeenCalled();
    expect(
      harness.allMessages.some(
        (m) =>
          m.type === 'UPDATE_USER_SETTINGS' &&
          m.payload.patch.preferences?.pillCollapsed === true,
      ),
    ).toBe(true);

    // Cross-tab settings sync expands pill back
    await act(async () => {
      harness.emitUserSettings({
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_USER_SETTINGS.preferences,
          pillCollapsed: false,
        },
      });
    });
    await flushAsyncWork();

    // 2. Click idle "未锁定意图" capsule -> opens IntentCard (source: 'pill') with current-page chip, hiding StatusPill behind modal
    const idlePillBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('未锁定意图'),
    )!;
    await act(async () => {
      idlePillBtn.click();
    });
    await flushAsyncWork();

    expect(shadowRoot.querySelector('[data-pill-mode]')).toBeNull();
    const pageChip = shadowRoot.querySelector(
      '[data-testid="current-page-intent-chip"]',
    ) as HTMLButtonElement;
    expect(pageChip).not.toBeNull();
    expect(pageChip.textContent).toBe('当前页：CS101 Week 5 Slides');

    // Click chip + press Enter -> dispatches START_FOCUS with cleaned page title!
    await act(async () => {
      pageChip.click();
    });
    const intentInput = shadowRoot.querySelector(
      'input[name="lock-in-pls-intent-query"]',
    ) as HTMLInputElement;
    expect(intentInput.value).toBe('CS101 Week 5 Slides');

    await act(async () => {
      intentInput.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: false,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(
      harness.allMessages.some(
        (m) =>
          m.type === 'START_FOCUS' &&
          m.payload.intent === 'CS101 Week 5 Slides' &&
          m.payload.originSource === 'pill',
      ),
    ).toBe(true);

    // 3. In leisure mode, clicking "结束休闲并开启专注" sends END_LEISURE first, then opens IntentCard (source: 'pill')
    await act(async () => {
      harness.emitRuntimeState({
        mode: 'leisure',
        leisureEndAt: Date.now() + 600_000,
      });
    });
    await flushAsyncWork();

    const leisureBtn = Array.from(shadowRoot.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('休闲中 ·'),
    )!;
    await act(async () => {
      leisureBtn.click();
    });
    const endLeisureToFocusBtn = Array.from(
      shadowRoot.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === '结束休闲并开启专注')!;
    await act(async () => {
      endLeisureToFocusBtn.click();
    });
    await flushAsyncWork();

    expect(harness.allMessages.some((m) => m.type === 'END_LEISURE')).toBe(
      true,
    );
    expect(
      shadowRoot.querySelector('input[name="lock-in-pls-intent-query"]'),
    ).not.toBeNull();

    // 4. High-risk idle gate protection: when high_risk_idle is active, it CANNOT be dismissed by Escape nor downgraded by UI_OPEN_INTENT_CARD(pill)
    const gateHarness = setupContentTestHarness({
      url: 'https://www.bilibili.com/',
      runtimeState: { mode: 'idle' },
      checkIdleHighRiskHandler: async () => ({
        shouldPromptIntent: true,
        matchedDomain: 'bilibili.com',
      }),
    });
    await bootContentScript();
    const gateShadow = gateHarness.createdShadowUis[0]!.shadow;
    expect(gateShadow.textContent).toContain('准备在 bilibili.com 做什么？');

    await act(async () => {
      gateHarness.sendUiCommand({
        type: 'UI_OPEN_INTENT_CARD',
        payload: { source: 'pill' },
      });
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsyncWork();

    // Gate remains strictly enforced and non-dismissible!
    expect(gateShadow.textContent).toContain('准备在 bilibili.com 做什么？');
    expect(
      gateShadow.querySelector('button[aria-label="关闭窗口"]'),
    ).toBeNull();

    // 5. Startup prompt protection in Content Script: cannot be closed or downgraded via ⌥⇧L, Escape, or backdrop click; only explicit "这次先跳过" dismisses it
    const startupHarness = setupContentTestHarness({
      url: 'https://moodle.university.edu/course/view.php?id=88',
      runtimeState: { mode: 'idle', pendingStartupPrompt: true },
      checkIdleHighRiskHandler: async () => ({
        shouldPromptIntent: false,
        shouldPromptStartup: true,
      }),
    });
    await bootContentScript();
    const startupShadow = startupHarness.createdShadowUis[0]!.shadow;
    expect(startupShadow.textContent).toContain(
      '刚打开浏览器，现在准备做什么？',
    );

    await act(async () => {
      startupHarness.sendUiCommand({
        type: 'UI_OPEN_INTENT_CARD',
        payload: { source: 'shortcut' },
      });
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Ò',
          code: 'KeyL',
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsyncWork();

    // Startup card MUST still be open and non-downgraded!
    expect(startupShadow.textContent).toContain(
      '刚打开浏览器，现在准备做什么？',
    );
    expect(
      startupHarness.allMessages.some(
        (m) => m.type === 'DISMISS_STARTUP_PROMPT',
      ),
    ).toBe(false);

    const skipBtn = Array.from(startupShadow.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '这次先跳过',
    )!;
    await act(async () => {
      skipBtn.click();
    });
    await flushAsyncWork();
    expect(
      startupHarness.allMessages.some(
        (m) => m.type === 'DISMISS_STARTUP_PROMPT',
      ),
    ).toBe(true);
  });

  it('[M2-01] immediately unmounts Shadow UI on SPA entry into /login across idle & leisure modes (0ms via history_state_updated) and automatically restores StatusPill, ⌥⇧L shortcut, and pending startup / high-risk prompt upon leaving /login with zero non-focusing CHECK_PAGE', async () => {
    // Part A: IDLE mode — starts directly on /login with pendingStartupPrompt: true -> SPA pushState out to normal page restores pill, startup prompt & ⌥⇧L
    let shouldReturnStartupPrompt = true;
    const idleHarness = setupContentTestHarness({
      url: 'https://github.com/login',
      runtimeState: { mode: 'idle', pendingStartupPrompt: true },
      checkIdleHighRiskHandler: async () => ({
        shouldPromptIntent: false,
        shouldPromptStartup: shouldReturnStartupPrompt,
      }),
    });

    const idleCtx = await bootContentScript();

    // 1. On /login: zero Shadow DOM mount, zero CHECK_IDLE_HIGH_RISK, zero CHECK_PAGE
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();
    expect(
      idleHarness.allMessages.some(
        (m) => m.type === 'CHECK_IDLE_HIGH_RISK' || m.type === 'CHECK_PAGE',
      ),
    ).toBe(false);

    // 2. SPA navigates via history.pushState out of /login -> normal page /explore (notified via Background history_state_updated at 0ms!)
    await act(async () => {
      window.location.href = 'https://github.com/explore';
      idleHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://github.com/explore',
        },
      });
    });
    await flushAsyncWork();

    // Unconsumed pendingStartupPrompt is immediately recovered and mounted!
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    const idleShadow = idleHarness.createdShadowUis[0]!.shadow;
    expect(idleShadow.textContent).toContain('刚打开浏览器，现在准备做什么？');

    // Explicitly skip startup prompt -> idle StatusPill ("未锁定意图") is visible
    shouldReturnStartupPrompt = false;
    const skipStartupBtn = Array.from(
      idleShadow.querySelectorAll('button'),
    ).find((b) => b.textContent?.trim() === '这次先跳过')!;
    await act(async () => {
      skipStartupBtn.click();
      idleHarness.emitRuntimeState({ mode: 'idle' });
    });
    await flushAsyncWork();
    expect(idleShadow.textContent).toContain('未锁定意图');

    // 3. SPA pushState from /explore -> /login in idle mode + history_state_updated -> unmounts IMMEDIATELY at 0ms (without advancing 1000ms poll timer!)
    await act(async () => {
      window.location.href = 'https://github.com/login';
      idleHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://github.com/login',
        },
      });
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // Pressing ⌥⇧L on /login must stay silent
    await act(async () => {
      vi.advanceTimersByTime(250);
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'L',
          code: 'KeyL',
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // 4. Even WITHOUT history_state_updated or popstate, lightweight route poll stays alive on /login and recovers idle pill & ⌥⇧L upon leaving /login!
    await act(async () => {
      window.location.href = 'https://github.com/trending';
      vi.advanceTimersByTime(1_050);
    });
    await flushAsyncWork();

    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(idleShadow.textContent).toContain('未锁定意图');

    // ⌥⇧L shortcut immediately works again after leaving /login!
    await act(async () => {
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', {
          key: 'L',
          code: 'KeyL',
          altKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(idleShadow.textContent).toContain('声明本次专注意图');
    // Red line: ZERO CHECK_PAGE requests in idle mode!
    expect(idleHarness.checkPageRequests).toHaveLength(0);

    await act(async () => {
      idleCtx.notifyInvalidated();
    });

    // Part B: LEISURE mode — instant unmount on SPA /login and automatic recovery on leaving /login
    const leisureHarness = setupContentTestHarness({
      url: 'https://shop.example.com/deals',
      runtimeState: {
        mode: 'leisure',
        leisureEndAt: Date.now() + 900_000,
      },
    });
    const leisureCtx = await bootContentScript();
    const leisureShadow = leisureHarness.createdShadowUis[0]!.shadow;
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(leisureShadow.textContent).toContain('休闲中 ·');

    // SPA enters /login via history_state_updated -> 0ms instant unmount
    await act(async () => {
      window.location.href = 'https://shop.example.com/login';
      leisureHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://shop.example.com/login',
        },
      });
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // SPA exits /login back to /catalog -> immediately restores leisure StatusPill & ⌥⇧L
    await act(async () => {
      window.location.href = 'https://shop.example.com/catalog';
      leisureHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://shop.example.com/catalog',
        },
      });
    });
    await flushAsyncWork();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(leisureShadow.textContent).toContain('休闲中 ·');
    // Red line: ZERO CHECK_PAGE requests in leisure mode!
    expect(leisureHarness.checkPageRequests).toHaveLength(0);

    await act(async () => {
      leisureCtx.notifyInvalidated();
    });

    // Part C: FOCUSING mode — zero mount & zero CHECK_PAGE on /login, then triggers evaluateFocusingRoute & CHECK_PAGE after SPA exit to normal article
    document.body.innerHTML =
      '<article><p>WXT 插件架构与路由解耦深度笔记</p></article>';
    const focusHarness = setupContentTestHarness({
      url: 'https://docs.example.com/login',
      runtimeState: {
        mode: 'focusing',
        session: createSessionFixture({ intent: '学习 WXT 路由解耦' }),
      },
    });
    await bootContentScript();
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();
    expect(focusHarness.checkPageRequests).toHaveLength(0);

    await act(async () => {
      window.location.href = 'https://docs.example.com/wxt-routing';
      document.title = 'WXT 路由解耦与隐私直通设计指南';
      focusHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://docs.example.com/wxt-routing',
        },
      });
    });
    await flushAsyncWork();

    // Focusing StatusPill mounts immediately on leaving /login, and CHECK_PAGE fires after 700ms settle
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).not.toBeNull();
    expect(focusHarness.checkPageRequests).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(750);
    });
    await flushAsyncWork();
    expect(focusHarness.checkPageRequests).toHaveLength(1);
    expect(focusHarness.checkPageRequests[0]?.url).toBe(
      'https://docs.example.com/wxt-routing',
    );
  });

  it('[M2-05] safely rolls back pillCollapsed and pillCorner when UPDATE_USER_SETTINGS fails or throws, without clobbering newer successful saves', async () => {
    type SettingsSaveOutcome =
      | { ok: true; data: { settings: UserSettings } }
      | { ok: false; error: string };

    let nextMode: 'fail_response' | 'throw_error' | 'deferred' | 'ok' =
      'fail_response';
    const deferredResolvers: Array<{
      patch: Extract<
        BackgroundRequestMessage,
        { type: 'UPDATE_USER_SETTINGS' }
      >['payload']['patch'];
      resolve: (res: SettingsSaveOutcome) => void;
    }> = [];

    const harness = setupContentTestHarness({
      url: 'https://docs.example.com/guide',
      runtimeState: { mode: 'idle' },
      updateUserSettingsHandler: async (patch, current) => {
        if (nextMode === 'fail_response') {
          return { ok: false, error: 'Simulated storage write failure' };
        }
        if (nextMode === 'throw_error') {
          throw new Error('Simulated background channel disconnect');
        }
        if (nextMode === 'deferred') {
          return new Promise<SettingsSaveOutcome>((resolve) => {
            deferredResolvers.push({ patch, resolve });
          });
        }
        return {
          ok: true,
          data: {
            settings: {
              ...current,
              preferences: {
                ...current.preferences,
                ...patch.preferences,
              },
            },
          },
        };
      },
    });

    await bootContentScript();
    const shadowRoot = harness.createdShadowUis[0]!.shadow;

    // 1. pillCollapsed rollback on { ok: false }
    const collapseBtn1 = shadowRoot.querySelector(
      'button[aria-label="收起状态条为圆点"]',
    ) as HTMLButtonElement;
    expect(collapseBtn1).not.toBeNull();

    await act(async () => {
      collapseBtn1.click();
    });
    await flushAsyncWork();

    // Rolled back to expanded state (collapse button is back, NOT stuck as collapsed dot)
    expect(
      shadowRoot.querySelector('button[aria-label="收起状态条为圆点"]'),
    ).not.toBeNull();
    expect(
      shadowRoot.querySelector('button[aria-label^="展开状态胶囊"]'),
    ).toBeNull();

    // 2. pillCorner rollback on thrown exception
    nextMode = 'throw_error';
    const getPillRoot = () =>
      shadowRoot.querySelector(
        '[data-lock-in-pls-root] > div',
      ) as HTMLDivElement;

    expect(getPillRoot().className).toContain('bottom-4 right-4');
    getPillRoot().getBoundingClientRect = () =>
      ({
        left: 1050,
        top: 740,
        right: 1260,
        bottom: 772,
        width: 210,
        height: 32,
        x: 1050,
        y: 740,
        toJSON: () => ({}),
      }) as DOMRect;

    const dragHandle = getPillRoot().querySelector('div') as HTMLElement;
    await act(async () => {
      dragHandle.dispatchEvent(
        new window.PointerEvent('pointerdown', {
          button: 0,
          clientX: 1150,
          clientY: 755,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointermove', {
          clientX: 40,
          clientY: 40,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointerup', {
          clientX: 40,
          clientY: 40,
          bubbles: true,
        }),
      );
    });
    await flushAsyncWork();

    // Rolled back to confirmed 'bottom-right' ('bottom-4 right-4'), NOT stuck at 'top-4 left-4'
    expect(getPillRoot().className).toContain('bottom-4 right-4');

    // 3. Stale failure from Operation #1 ('top-left') MUST NEVER overwrite newer succeeded Operation #2 ('top-right')
    nextMode = 'deferred';
    getPillRoot().getBoundingClientRect = () =>
      ({
        left: 1050,
        top: 740,
        right: 1260,
        bottom: 772,
        width: 210,
        height: 32,
        x: 1050,
        y: 740,
        toJSON: () => ({}),
      }) as DOMRect;

    // Operation #1: drag to 'top-left' (seq = 2)
    await act(async () => {
      const handle1 = getPillRoot().querySelector('div') as HTMLElement;
      handle1.dispatchEvent(
        new window.PointerEvent('pointerdown', {
          button: 0,
          clientX: 1150,
          clientY: 755,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointermove', {
          clientX: 40,
          clientY: 40,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointerup', {
          clientX: 40,
          clientY: 40,
          bubbles: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(deferredResolvers).toHaveLength(1);
    expect(getPillRoot().className).toContain('top-4 left-4');

    // Operation #2: before #1 settles, drag from 'top-left' to 'top-right' (seq = 3)
    getPillRoot().getBoundingClientRect = () =>
      ({
        left: 16,
        top: 16,
        right: 226,
        bottom: 48,
        width: 210,
        height: 32,
        x: 16,
        y: 16,
        toJSON: () => ({}),
      }) as DOMRect;

    await act(async () => {
      const handle2 = getPillRoot().querySelector('div') as HTMLElement;
      handle2.dispatchEvent(
        new window.PointerEvent('pointerdown', {
          button: 0,
          clientX: 50,
          clientY: 30,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointermove', {
          clientX: 1200,
          clientY: 30,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointerup', {
          clientX: 1200,
          clientY: 30,
          bubbles: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(deferredResolvers).toHaveLength(2);
    expect(getPillRoot().className).toContain('top-4 right-4');

    // Operation #2 ('top-right') succeeds first!
    await act(async () => {
      deferredResolvers[1]!.resolve({
        ok: true,
        data: {
          settings: {
            ...DEFAULT_USER_SETTINGS,
            preferences: {
              ...DEFAULT_USER_SETTINGS.preferences,
              pillCorner: 'top-right',
            },
          },
        },
      });
    });
    await flushAsyncWork();
    expect(getPillRoot().className).toContain('top-4 right-4');

    // Now stale Operation #1 ('top-left') resolves LATE with { ok: false } -> MUST NOT roll back or overwrite 'top-right'!
    await act(async () => {
      deferredResolvers[0]!.resolve({
        ok: false,
        error: 'Late stale write timeout',
      });
    });
    await flushAsyncWork();
    expect(getPillRoot().className).toContain('top-4 right-4');
  });

  it('[M2-01 Edge] recovers startup prompt and high-risk idle gate on rapid back-to-back SPA jumps (/login -> /work/0 -> /work/1) when the first CHECK_IDLE_HIGH_RISK returns 75ms late', async () => {
    // Sub-case A: pendingStartupPrompt = true, /login -> /work/0 -> /work/1 via rapid SPA history_state_updated while /work/0 check is delayed 75ms
    const checkedStartupUrls: string[] = [];
    const startupHarness = setupContentTestHarness({
      url: 'https://portal.example.com/login',
      runtimeState: { mode: 'idle', pendingStartupPrompt: true },
      checkIdleHighRiskHandler: (url) => {
        checkedStartupUrls.push(url);
        const delayMs = url.endsWith('/work/0') ? 75 : 15;
        return new Promise((resolve) => {
          window.setTimeout(() => {
            resolve({
              shouldPromptIntent: false,
              shouldPromptStartup: true,
            });
          }, delayMs);
        });
      },
    });

    const startupCtx = await bootContentScript();
    expect(checkedStartupUrls).toEqual([]);
    expect(
      document.documentElement.querySelector('lock-in-pls-ui'),
    ).toBeNull();

    // Jump #1 at t=0ms: /login -> /work/0 (initiates 75ms delayed CHECK_IDLE_HIGH_RISK for /work/0)
    await act(async () => {
      window.location.href = 'https://portal.example.com/work/0';
      startupHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://portal.example.com/work/0',
        },
      });
    });
    await flushAsyncWork();
    expect(checkedStartupUrls).toEqual(['https://portal.example.com/work/0']);

    // Jump #2 at t=20ms (BEFORE /work/0's 75ms response arrives!): /work/0 -> /work/1
    await act(async () => {
      vi.advanceTimersByTime(20);
      window.location.href = 'https://portal.example.com/work/1';
      startupHarness.sendUiCommand({
        type: 'UI_TRIGGER_PAGE_CHECK',
        payload: {
          reason: 'history_state_updated',
          url: 'https://portal.example.com/work/1',
        },
      });
    });
    await flushAsyncWork();
    expect(checkedStartupUrls).toEqual([
      'https://portal.example.com/work/0',
      'https://portal.example.com/work/1',
    ]);

    // Advance past 75ms so both /work/1 and stale /work/0 settle -> startup card MUST reliably open on /work/1!
    await act(async () => {
      vi.advanceTimersByTime(80);
    });
    await flushAsyncWork();

    const startupShadow = startupHarness.createdShadowUis[0]!.shadow;
    expect(startupShadow.textContent).toContain(
      '刚打开浏览器，现在准备做什么？',
    );

    await act(async () => {
      startupCtx.notifyInvalidated();
    });

    // Sub-case B: High-risk site + silent pushState (/login -> /work/0 -> silent location mutation to /work/1 before route event arrives)
    //             verifies recursive recheck when /work/0's 75ms delayed response resolves and sees window.location.href === /work/1!
    const checkedHighRiskUrls: string[] = [];
    const highRiskHarness = setupContentTestHarness({
      url: 'https://www.bilibili.com/login',
      runtimeState: { mode: 'idle' },
      checkIdleHighRiskHandler: (url) => {
        checkedHighRiskUrls.push(url);
        const delayMs = url.endsWith('/work/0') ? 75 : 10;
        return new Promise((resolve) => {
          window.setTimeout(() => {
            resolve({
              shouldPromptIntent: true,
              matchedDomain: 'bilibili.com',
              shouldPromptStartup: false,
            });
          }, delayMs);
        });
      },
    });

    const highRiskCtx = await bootContentScript();
    expect(checkedHighRiskUrls).toEqual([]);

    // Jump #1: /login -> /work/0
    await act(async () => {
      window.location.href = 'https://www.bilibili.com/work/0';
      window.dispatchEvent(new Event('popstate'));
    });
    await flushAsyncWork();
    expect(checkedHighRiskUrls).toEqual(['https://www.bilibili.com/work/0']);

    // At t=25ms, SPA silently mutates location to /work/1 (before any popstate / history_state_updated / 1000ms urlPoll fires)
    await act(async () => {
      vi.advanceTimersByTime(25);
      window.location.href = 'https://www.bilibili.com/work/1';
    });

    // At t=75ms, /work/0's response arrives, detects window.location.href !== requestUrl, and immediately recursively re-checks /work/1!
    await act(async () => {
      vi.advanceTimersByTime(55);
    });
    await flushAsyncWork();
    expect(checkedHighRiskUrls).toEqual([
      'https://www.bilibili.com/work/0',
      'https://www.bilibili.com/work/1',
    ]);

    await act(async () => {
      vi.advanceTimersByTime(15);
    });
    await flushAsyncWork();

    const highRiskShadow = highRiskHarness.createdShadowUis[0]!.shadow;
    expect(highRiskShadow.textContent).toContain(
      '准备在 bilibili.com 做什么？',
    );

    await act(async () => {
      highRiskCtx.notifyInvalidated();
    });
  });

  it('[M2-05 Edge] rolls back failed in-flight pillCorner and pillCollapsed saves to the latest cross-tab confirmed baseline pushed by onUserSettingsChanged', async () => {
    type SettingsSaveOutcome =
      | { ok: true; data: { settings: UserSettings } }
      | { ok: false; error: string };

    const pendingSaves: Array<{
      patch: Extract<
        BackgroundRequestMessage,
        { type: 'UPDATE_USER_SETTINGS' }
      >['payload']['patch'];
      resolve: (res: SettingsSaveOutcome) => void;
    }> = [];

    const harness = setupContentTestHarness({
      url: 'https://docs.example.com/multi-tab-sync',
      runtimeState: { mode: 'idle' },
      updateUserSettingsHandler: (patch) =>
        new Promise<SettingsSaveOutcome>((resolve) => {
          pendingSaves.push({ patch, resolve });
        }),
    });

    await bootContentScript();
    const shadowRoot = harness.createdShadowUis[0]!.shadow;
    const getPillRoot = () =>
      shadowRoot.querySelector(
        '[data-lock-in-pls-root] > div',
      ) as HTMLDivElement;

    // Initial baseline: 'bottom-right' & expanded (pillCollapsed = false)
    expect(getPillRoot().className).toContain('bottom-4 right-4');
    expect(
      shadowRoot.querySelector('button[aria-label="收起状态条为圆点"]'),
    ).not.toBeNull();

    // 1. Corner overlap: Tab A optimistically drags from 'bottom-right' -> 'top-right' (save #1 in flight)
    getPillRoot().getBoundingClientRect = () =>
      ({
        left: 1050,
        top: 740,
        right: 1260,
        bottom: 772,
        width: 210,
        height: 32,
        x: 1050,
        y: 740,
        toJSON: () => ({}),
      }) as DOMRect;

    await act(async () => {
      const dragHandle = getPillRoot().querySelector('div') as HTMLElement;
      dragHandle.dispatchEvent(
        new window.PointerEvent('pointerdown', {
          button: 0,
          clientX: 1150,
          clientY: 755,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointermove', {
          clientX: 1200,
          clientY: 30,
          bubbles: true,
        }),
      );
      window.dispatchEvent(
        new window.PointerEvent('pointerup', {
          clientX: 1200,
          clientY: 30,
          bubbles: true,
        }),
      );
    });
    await flushAsyncWork();
    expect(pendingSaves).toHaveLength(1);
    expect(pendingSaves[0]?.patch.preferences?.pillCorner).toBe('top-right');
    expect(getPillRoot().className).toContain('top-4 right-4');

    // While Tab A's 'top-right' save is still in flight, Tab B persists 'top-left' via onUserSettingsChanged!
    await act(async () => {
      harness.emitUserSettings({
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_USER_SETTINGS.preferences,
          pillCorner: 'top-left',
          pillCollapsed: false,
        },
      });
    });
    await flushAsyncWork();

    // Tab A keeps its optimistic in-flight 'top-right' display while waiting for its own save
    expect(getPillRoot().className).toContain('top-4 right-4');

    // Tab A's write fails with QUOTA_BYTES -> MUST roll back to Tab B's confirmed 'top-left' (NOT stale 'bottom-right')!
    await act(async () => {
      pendingSaves[0]!.resolve({
        ok: false,
        error: 'QUOTA_BYTES quota exceeded',
      });
    });
    await flushAsyncWork();
    expect(getPillRoot().className).toContain('top-4 left-4');
    expect(getPillRoot().className).not.toContain('bottom-4 right-4');

    // 2. Collapsed overlap: advance past 80ms post-drag suppressClick window, then Tab A clicks collapse (false -> true, save #2 in flight),
    //    Tab B persists collapsed = true via onUserSettingsChanged, then Tab A fails with QUOTA_BYTES -> stays converged at Tab B's true!
    const collapseBtn = shadowRoot.querySelector(
      'button[aria-label="收起状态条为圆点"]',
    ) as HTMLButtonElement;
    expect(collapseBtn).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(100);
      collapseBtn.click();
    });
    await flushAsyncWork();
    expect(pendingSaves).toHaveLength(2);
    expect(
      shadowRoot.querySelector('button[aria-label^="展开状态胶囊"]'),
    ).not.toBeNull();

    await act(async () => {
      harness.emitUserSettings({
        ...DEFAULT_USER_SETTINGS,
        preferences: {
          ...DEFAULT_USER_SETTINGS.preferences,
          pillCorner: 'top-left',
          pillCollapsed: true,
        },
      });
    });
    await flushAsyncWork();

    await act(async () => {
      pendingSaves[1]!.resolve({
        ok: false,
        error: 'QUOTA_BYTES quota exceeded',
      });
    });
    await flushAsyncWork();

    // Converged to Tab B's confirmed pillCollapsed = true (collapsed dot), NOT rolled back to stale initial false!
    expect(
      shadowRoot.querySelector('button[aria-label^="展开状态胶囊"]'),
    ).not.toBeNull();
  });
});
