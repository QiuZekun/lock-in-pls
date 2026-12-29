// @vitest-environment happy-dom
import React, { act } from 'react';
import ReactDOM, { type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App as OptionsApp } from '../entrypoints/options/App';
import { App as PopupApp } from '../entrypoints/popup/App';
import {
  App as StartupPromptApp,
  PREVIEW_EXIT_DELAY_MS,
} from '../entrypoints/startup-prompt/App';
import { IntentCard } from '../src/components/IntentCard';
import { StatusPill } from '../src/components/StatusPill';
import { WrapUpModal } from '../src/components/WrapUpModal';
import {
  DEFAULT_USER_SETTINGS,
  STORAGE_KEYS,
} from '../src/constants/defaults';
import type { BackgroundRequestMessage } from '../src/types/messages';
import type { RuntimeState, SessionLog, SessionState } from '../src/types/state';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

function createSessionFixture(overrides?: Partial<SessionState>): SessionState {
  return {
    id: 'sess-ui-test-1',
    intent: '排查 LTspice 仿真收敛报错',
    startedAt: 1_700_000_000_000,
    endAt: 1_700_001_800_000,
    consecutiveOffTrackCount: 0,
    nudgeCount: 1,
    tabLastOnTrackUrl: {},
    passedUrlCache: {},
    whitelistUrls: [],
    snoozedTabs: {},
    onTrackRefs: [
      {
        title: 'LTspice Timestep Too Small 排查指南',
        url: 'https://example.com/ltspice-fix',
        visitedAt: 1_700_000_100_000,
      },
      {
        title: '运放电路稳定性分析教程',
        url: 'https://www.bilibili.com/video/BV1opamp',
        visitedAt: 1_700_000_200_000,
      },
    ],
    ...overrides,
  };
}

function installMockChromeEnv(options?: {
  initialRuntimeState?: RuntimeState;
}) {
  let store: Record<string, unknown> = {
    [STORAGE_KEYS.USER_SETTINGS]: structuredClone(DEFAULT_USER_SETTINGS),
    [STORAGE_KEYS.RUNTIME_STATE]: structuredClone(
      options?.initialRuntimeState ?? {
        mode: 'idle',
        pendingStartupPrompt: true,
      },
    ),
  };

  const storageListeners = new Set<StorageChangeListener>();
  const sentMessages: BackgroundRequestMessage[] = [];

  const emitStorageChange = (
    changes: Record<string, chrome.storage.StorageChange>,
  ) => {
    for (const listener of storageListeners) {
      listener(changes, 'local');
    }
  };

  const local = {
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (!keys) return structuredClone(store);
      if (typeof keys === 'string') {
        return keys in store ? { [keys]: structuredClone(store[keys]) } : {};
      }
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (k in store) out[k] = structuredClone(store[k]);
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      const changes: Record<string, chrome.storage.StorageChange> = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = {
          oldValue: k in store ? structuredClone(store[k]) : undefined,
          newValue: structuredClone(v),
        };
        store[k] = structuredClone(v);
      }
      emitStorageChange(changes);
    }),
  };

  const tabsCreate = vi.fn(async (_props: chrome.tabs.CreateProperties) => ({
    id: 99,
    windowId: 1,
  }));
  const tabsRemove = vi.fn(async (_tabId: number) => undefined);
  const tabsUpdate = vi.fn(async (_tabId: number, _props: unknown) => ({}));
  const tabsGetCurrent = vi.fn(async () => ({ id: 77, windowId: 1 }));
  const tabsQuery = vi.fn(async () => [
    { id: 10, windowId: 1, url: 'chrome-extension://test-id/options.html' },
    {
      id: 77,
      windowId: 1,
      url: 'chrome-extension://test-id/startup-prompt.html?preview=1',
    },
  ]);

  const sendMessage = vi.fn(
    async (
      msg: BackgroundRequestMessage,
    ): Promise<{ ok: boolean; data?: unknown; error?: string }> => {
      sentMessages.push(msg);
      if (msg.type === 'GET_STATE') {
        return {
          ok: true,
          data: {
            runtimeState: structuredClone(store[STORAGE_KEYS.RUNTIME_STATE]),
            settings: structuredClone(store[STORAGE_KEYS.USER_SETTINGS]),
          },
        };
      }
      if (msg.type === 'GET_SESSION_LOGS') {
        return {
          ok: true,
          data: { logs: [] },
        };
      }
      return {
        ok: true,
        data: {
          runtimeState: structuredClone(store[STORAGE_KEYS.RUNTIME_STATE]),
        },
      };
    },
  );

  vi.stubGlobal('chrome', {
    storage: {
      local,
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
      getURL: vi.fn((path: string) => `chrome-extension://test-ext-id/${path}`),
      sendMessage,
    },
    tabs: {
      create: tabsCreate,
      remove: tabsRemove,
      update: tabsUpdate,
      getCurrent: tabsGetCurrent,
      query: tabsQuery,
    },
  });

  return {
    local,
    sentMessages,
    sendMessage,
    tabsCreate,
    tabsRemove,
    tabsUpdate,
    emitRuntimeStateChange(nextState: RuntimeState) {
      const prev = structuredClone(store[STORAGE_KEYS.RUNTIME_STATE]);
      store[STORAGE_KEYS.RUNTIME_STATE] = structuredClone(nextState);
      emitStorageChange({
        [STORAGE_KEYS.RUNTIME_STATE]: {
          oldValue: prev,
          newValue: structuredClone(nextState),
        },
      });
    },
    clearStore() {
      store = {};
    },
  };
}

function setInputValue(input: HTMLInputElement, nextValue: string) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  )?.set;
  if (nativeSetter) {
    nativeSetter.call(input, nextValue);
  } else {
    input.value = nextValue;
  }
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

describe('Phase 7.0-B UI Interactions & Preview Sandbox Regression (QA-03 / QA-04 / QA-17)', () => {
  const activeRoots: Array<{ root: Root; host: HTMLElement }> = [];

  beforeEach(() => {
    document.body.innerHTML = '';
    window.location.href = 'https://www.bilibili.com/video/BV1test';
  });

  afterEach(async () => {
    vi.useRealTimers();
    while (activeRoots.length > 0) {
      const entry = activeRoots.pop()!;
      await act(async () => {
        entry.root.unmount();
      });
      entry.host.remove();
    }
    vi.unstubAllGlobals();
  });

  function mountInDom(element: React.ReactElement) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = ReactDOM.createRoot(container);
    activeRoots.push({ root, host: container });
    return { container, root };
  }

  function mountInShadowDom(element: React.ReactElement) {
    const shadowHost = document.createElement('lock-in-pls-ui');
    document.documentElement.appendChild(shadowHost);
    const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
    const shadowContainer = document.createElement('div');
    const mountEl = document.createElement('div');
    mountEl.setAttribute('data-lock-in-pls-root', 'true');
    shadowContainer.appendChild(mountEl);
    shadowRoot.appendChild(shadowContainer);
    const root = ReactDOM.createRoot(mountEl);
    activeRoots.push({ root, host: shadowHost });
    return { shadowHost, shadowRoot, shadowContainer, mountEl, root };
  }

  describe('[QA-03] Options "预览询问页" & startup-prompt.html?preview=1 pure sandbox isolation', () => {
    it('opens startup-prompt.html?preview=1 from Options preview button', async () => {
      const env = installMockChromeEnv();
      window.location.href = 'chrome-extension://test-ext-id/options.html';

      const { container, root } = mountInDom(<OptionsApp />);
      await act(async () => {
        root.render(<OptionsApp />);
      });

      const previewBtn = Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent?.includes('预览询问页'),
      );
      expect(previewBtn).toBeDefined();

      await act(async () => {
        previewBtn!.click();
      });

      expect(env.tabsCreate).toHaveBeenCalledTimes(1);
      expect(env.tabsCreate).toHaveBeenCalledWith({
        url: 'chrome-extension://test-ext-id/startup-prompt.html?preview=1',
        active: true,
      });
    });

    it('renders preview banner, ignores external onRuntimeStateChanged, and performs zero background state mutations on Start Focus / Start Leisure / Skip', async () => {
      vi.useFakeTimers();

      for (const actionKind of ['focus', 'leisure', 'skip'] as const) {
        const env = installMockChromeEnv({
          initialRuntimeState: {
            mode: 'focusing',
            session: createSessionFixture(),
          },
        });
        window.location.href =
          'chrome-extension://test-ext-id/startup-prompt.html?preview=1';

        const { container, root } = mountInDom(<StartupPromptApp />);
        await act(async () => {
          root.render(<StartupPromptApp />);
        });

        // 1. Shows clear preview mode banner
        expect(container.textContent).toContain(
          '预览模式 · 操作仅演示交互，不会影响当前专注或休闲状态',
        );

        // 2. External runtime state transitions MUST NOT auto-close the preview tab
        await act(async () => {
          env.emitRuntimeStateChange({
            mode: 'idle',
            pendingStartupPrompt: false,
          });
          env.emitRuntimeStateChange({
            mode: 'leisure',
            leisureEndAt: Date.now() + 900_000,
          });
        });
        expect(env.tabsRemove).not.toHaveBeenCalled();

        // 3. Trigger the user action in preview mode
        if (actionKind === 'focus') {
          const input = container.querySelector(
            'input[name="lock-in-pls-intent-query"]',
          ) as HTMLInputElement;
          expect(input).not.toBeNull();
          await act(async () => {
            setInputValue(input, '仅演示查文档');
          });
          const startBtn = Array.from(
            container.querySelectorAll('button'),
          ).find((b) => b.textContent?.includes('开始专注'));
          expect(startBtn).toBeDefined();
          await act(async () => {
            startBtn!.click();
          });
          expect(container.textContent).toContain('预览演示：已模拟开启专注');
        } else if (actionKind === 'leisure') {
          const leisure15Btn = Array.from(
            container.querySelectorAll('button'),
          ).find((b) => b.textContent?.trim() === '15 分钟');
          expect(leisure15Btn).toBeDefined();
          await act(async () => {
            leisure15Btn!.click();
          });
          expect(container.textContent).toContain('预览演示：已模拟开启纯休闲');
        } else {
          const skipBtn = Array.from(container.querySelectorAll('button')).find(
            (b) => b.textContent?.includes('这次先跳过'),
          );
          expect(skipBtn).toBeDefined();
          await act(async () => {
            skipBtn!.click();
          });
          expect(container.textContent).toContain('预览演示：已模拟跳过询问');
        }

        // Advance preview feedback timer so the preview tab closes
        await act(async () => {
          vi.advanceTimersByTime(PREVIEW_EXIT_DELAY_MS + 30);
        });

        // 4. Zero mutating background messages & zero storage writes!
        expect(env.sentMessages).toEqual([]);
        expect(env.local.set).not.toHaveBeenCalled();
        expect(env.tabsRemove).toHaveBeenCalledWith(77);

        await act(async () => {
          root.unmount();
        });
        container.remove();
        activeRoots.pop();
      }
    });
  });

  describe('[QA-04] Web WrapUpModal inside Shadow DOM saves on Enter while isolating host page shortcuts', () => {
    it('saves takeaway on Enter inside Shadow DOM input, ignores IME composing Enter, keeps Stage A Esc in input, closes Stage B on Enter/Esc, and never leaks key events to host page', async () => {
      const session = createSessionFixture();
      const savedLogFixture: SessionLog = {
        id: session.id,
        intent: session.intent,
        startedAt: session.startedAt,
        endedAt: session.startedAt + 1_200_000,
        durationMin: 20,
        takeaway: '补 GND 参考节点后仿真正常收敛',
        refs: [{ title: 'LTspice Timestep Too Small 排查指南', url: 'https://example.com/ltspice-fix' }],
        nudgeCount: 1,
      };

      const onSave = vi.fn(async () => savedLogFixture);
      const onSkip = vi.fn(async () => undefined);
      const onClose = vi.fn();

      // Host page (e.g. Bilibili / YouTube) bubble listeners that MUST NEVER fire
      const hostBubbleKeyDown = vi.fn();
      const hostBubbleKeyUp = vi.fn();
      const hostBubbleKeyPress = vi.fn();
      window.addEventListener('keydown', hostBubbleKeyDown);
      window.addEventListener('keyup', hostBubbleKeyUp);
      window.addEventListener('keypress', hostBubbleKeyPress);

      try {
        const { shadowRoot, root } = mountInShadowDom(
          <WrapUpModal
            session={session}
            variant="modal"
            onSave={onSave}
            onSkip={onSkip}
            onClose={onClose}
          />,
        );

        await act(async () => {
          root.render(
            <WrapUpModal
              session={session}
              variant="modal"
              onSave={onSave}
              onSkip={onSkip}
              onClose={onClose}
            />,
          );
        });

        const input = shadowRoot.querySelector(
          '#lock-in-pls-wrapup-input',
        ) as HTMLInputElement;
        expect(input).not.toBeNull();

        await act(async () => {
          setInputValue(input, '  补 GND 参考节点后仿真正常收敛  ');
        });

        // 1. Typing shortcut keys like 'f' / 'k' / Space inside input must NOT leak to host bubble listeners
        await act(async () => {
          input.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'f',
              bubbles: true,
              composed: true,
            }),
          );
          input.dispatchEvent(
            new window.KeyboardEvent('keypress', {
              key: 'f',
              bubbles: true,
              composed: true,
            }),
          );
          input.dispatchEvent(
            new window.KeyboardEvent('keyup', {
              key: 'f',
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(hostBubbleKeyDown).not.toHaveBeenCalled();
        expect(hostBubbleKeyPress).not.toHaveBeenCalled();
        expect(hostBubbleKeyUp).not.toHaveBeenCalled();

        // 2. Stage A Escape keeps modal open and focuses input (does NOT call onClose)
        input.blur();
        await act(async () => {
          input.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(onClose).not.toHaveBeenCalled();
        expect(onSave).not.toHaveBeenCalled();

        // 3. Pressing Enter while IME isComposing === true must NOT trigger save
        await act(async () => {
          input.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'Enter',
              isComposing: true,
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(onSave).not.toHaveBeenCalled();

        // 4. Host page stray keydown outside modal (e.g. focus slipped to document.body) is blocked in capture phase
        await act(async () => {
          document.body.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: ' ',
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(hostBubbleKeyDown).not.toHaveBeenCalled();

        // 5. Pressing Enter (isComposing: false) inside Shadow DOM input MUST trigger onSave!
        await act(async () => {
          input.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'Enter',
              isComposing: false,
              bubbles: true,
              composed: true,
              cancelable: true,
            }),
          );
        });

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({
          takeaway: '补 GND 参考节点后仿真正常收敛',
          refs: [
            {
              title: 'LTspice Timestep Too Small 排查指南',
              url: 'https://example.com/ltspice-fix',
            },
            {
              title: '运放电路稳定性分析教程',
              url: 'https://www.bilibili.com/video/BV1opamp',
            },
          ],
          sessionSnapshot: session,
        });
        expect(hostBubbleKeyDown).not.toHaveBeenCalled();

        // 6. Stage B ('export') is now rendered; pressing Enter closes the modal
        expect(shadowRoot.textContent).toContain('笔记已保存至最近记录');
        await act(async () => {
          window.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'Enter',
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(onClose).toHaveBeenCalledTimes(1);

        // Stage B Escape also closes the modal
        await act(async () => {
          window.dispatchEvent(
            new window.KeyboardEvent('keydown', {
              key: 'Escape',
              bubbles: true,
              composed: true,
            }),
          );
        });
        expect(onClose).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener('keydown', hostBubbleKeyDown);
        window.removeEventListener('keyup', hostBubbleKeyUp);
        window.removeEventListener('keypress', hostBubbleKeyPress);
      }
    });
  });

  describe('[QA-17] StatusPill active drag cleanup on unmount and window blur', () => {
    it('removes window pointer/blur listeners on mid-drag unmount, clears 80ms suppressClick timer, and never triggers onCornerChange after unmount', async () => {
      vi.useFakeTimers();
      Object.defineProperty(window, 'innerWidth', {
        value: 1280,
        configurable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: 800,
        configurable: true,
      });

      const addSpy = vi.spyOn(window, 'addEventListener');
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      const onCornerChange = vi.fn();

      const { container, root } = mountInDom(
        <StatusPill
          runtimeState={{ mode: 'focusing', session: createSessionFixture() }}
          corner="bottom-right"
          onCornerChange={onCornerChange}
          onSwitchIntent={async () => undefined}
          onCompleteFocus={async () => undefined}
          onCancelFocus={async () => undefined}
        />,
      );

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{ mode: 'focusing', session: createSessionFixture() }}
            corner="bottom-right"
            onCornerChange={onCornerChange}
            onSwitchIntent={async () => undefined}
            onCompleteFocus={async () => undefined}
            onCancelFocus={async () => undefined}
          />,
        );
      });

      const pillWrapper = container.firstElementChild as HTMLElement;
      expect(pillWrapper).not.toBeNull();
      pillWrapper.getBoundingClientRect = () =>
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

      const dragTarget = pillWrapper.querySelector('div') as HTMLElement;
      expect(dragTarget).not.toBeNull();

      // 1. Start dragging past threshold toward top-left
      await act(async () => {
        dragTarget.dispatchEvent(
          new window.PointerEvent('pointerdown', {
            button: 0,
            clientX: 1150,
            clientY: 755,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointermove', {
            clientX: 80,
            clientY: 50,
            bubbles: true,
          }),
        );
      });

      const dragEventTypes = ['pointermove', 'pointerup', 'pointercancel', 'blur'];
      for (const evtType of dragEventTypes) {
        expect(
          addSpy.mock.calls.some((call) => call[0] === evtType),
        ).toBe(true);
      }

      // 2. Unmount StatusPill while drag is still active!
      await act(async () => {
        root.unmount();
      });
      activeRoots.pop();
      container.remove();

      for (const evtType of dragEventTypes) {
        expect(
          removeSpy.mock.calls.some((call) => call[0] === evtType),
        ).toBe(true);
      }

      // 3. Dispatching pointermove and pointerup at top-left after unmount MUST NOT call onCornerChange
      await act(async () => {
        window.dispatchEvent(
          new window.PointerEvent('pointermove', {
            clientX: 40,
            clientY: 30,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointerup', {
            clientX: 40,
            clientY: 30,
            bubbles: true,
          }),
        );
        vi.advanceTimersByTime(300);
      });

      expect(onCornerChange).not.toHaveBeenCalled();
    });

    it('cleans up active drag on window blur without persisting corner change, and clears 80ms suppressClick timer if unmounted right after drop', async () => {
      vi.useFakeTimers();
      Object.defineProperty(window, 'innerWidth', {
        value: 1280,
        configurable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: 800,
        configurable: true,
      });

      const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');
      const onCornerChange = vi.fn();

      const { container, root } = mountInDom(
        <StatusPill
          runtimeState={{ mode: 'focusing', session: createSessionFixture() }}
          corner="bottom-right"
          onCornerChange={onCornerChange}
          onSwitchIntent={async () => undefined}
          onCompleteFocus={async () => undefined}
          onCancelFocus={async () => undefined}
        />,
      );

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{ mode: 'focusing', session: createSessionFixture() }}
            corner="bottom-right"
            onCornerChange={onCornerChange}
            onSwitchIntent={async () => undefined}
            onCompleteFocus={async () => undefined}
            onCancelFocus={async () => undefined}
          />,
        );
      });

      const pillWrapper = container.firstElementChild as HTMLElement;
      pillWrapper.getBoundingClientRect = () =>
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
      const dragTarget = pillWrapper.querySelector('div') as HTMLElement;

      // Part A: window blur mid-drag resets transform and aborts drag without calling onCornerChange
      await act(async () => {
        dragTarget.dispatchEvent(
          new window.PointerEvent('pointerdown', {
            button: 0,
            clientX: 1150,
            clientY: 755,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointermove', {
            clientX: 60,
            clientY: 60,
            bubbles: true,
          }),
        );
      });
      expect(pillWrapper.style.transform).toContain('translate3d');

      await act(async () => {
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(
          new window.PointerEvent('pointerup', {
            clientX: 60,
            clientY: 60,
            bubbles: true,
          }),
        );
      });
      expect(pillWrapper.style.transform).toBe('');
      expect(onCornerChange).not.toHaveBeenCalled();

      // Part B: complete a valid drop to top-left (starts 80ms suppressClick timer), then unmount at 20ms
      await act(async () => {
        dragTarget.dispatchEvent(
          new window.PointerEvent('pointerdown', {
            button: 0,
            clientX: 1150,
            clientY: 755,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointermove', {
            clientX: 50,
            clientY: 40,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointerup', {
            clientX: 50,
            clientY: 40,
            bubbles: true,
          }),
        );
      });
      expect(onCornerChange).toHaveBeenCalledTimes(1);
      expect(onCornerChange).toHaveBeenCalledWith('top-left');

      clearTimeoutSpy.mockClear();
      await act(async () => {
        vi.advanceTimersByTime(20);
        root.unmount();
      });
      activeRoots.pop();
      container.remove();

      // 80ms suppressClick timeout was cleared on unmount
      expect(clearTimeoutSpy).toHaveBeenCalled();
    });
  });

  describe('[N-01] Formal startup-prompt.html prioritizes pendingWrapUpSession before rendering startup IntentCard', () => {
    it('renders WrapUpModal first when pendingWrapUpSession exists, transitions smoothly to startup IntentCard after save+close or skip, and never silently discards previous session', async () => {
      const pendingSession = createSessionFixture({
        id: 'sess-startup-wrapup-prev',
        intent: '昨晚未收尾的电路仿真排查',
      });

      // Case A: Save takeaway -> Stage B Markdown export -> Close -> Smoothly shows startup IntentCard -> Start new focus
      const envSave = installMockChromeEnv({
        initialRuntimeState: {
          mode: 'idle',
          pendingStartupPrompt: true,
          pendingWrapUpSession: pendingSession,
        },
      });
      envSave.sendMessage.mockImplementation(
        async (msg: BackgroundRequestMessage) => {
          envSave.sentMessages.push(msg);
          if (msg.type === 'GET_STATE') {
            return {
              ok: true,
              data: {
                runtimeState: {
                  mode: 'idle' as const,
                  pendingStartupPrompt: true,
                  pendingWrapUpSession: pendingSession,
                },
                settings: structuredClone(DEFAULT_USER_SETTINGS),
              },
            };
          }
          if (msg.type === 'COMPLETE_FOCUS') {
            const nextState: RuntimeState = {
              mode: 'idle',
              pendingStartupPrompt: true,
            };
            envSave.emitRuntimeStateChange(nextState);
            return {
              ok: true,
              data: {
                runtimeState: nextState,
                log: {
                  id: pendingSession.id,
                  intent: pendingSession.intent,
                  startedAt: pendingSession.startedAt,
                  endedAt: pendingSession.startedAt + 1_500_000,
                  durationMin: 25,
                  takeaway: msg.payload.takeaway ?? '',
                  refs: msg.payload.refs ?? [],
                  nudgeCount: pendingSession.nudgeCount,
                },
              },
            };
          }
          if (msg.type === 'START_FOCUS') {
            const nextState: RuntimeState = {
              mode: 'focusing',
              session: createSessionFixture({
                id: 'sess-today-new',
                intent: msg.payload.intent,
              }),
            };
            return { ok: true, data: { runtimeState: nextState } };
          }
          return { ok: true, data: { runtimeState: { mode: 'idle' as const } } };
        },
      );

      // Formal non-preview startup-prompt.html URL (no ?preview=1)
      window.location.href =
        'chrome-extension://test-ext-id/startup-prompt.html';

      const { container, root } = mountInDom(<StartupPromptApp />);
      await act(async () => {
        root.render(<StartupPromptApp />);
      });

      // 1. WrapUpModal MUST render first; startup IntentCard input MUST NOT render yet
      expect(container.textContent).toContain('收尾沉淀');
      expect(container.textContent).toContain('昨晚未收尾的电路仿真排查');
      expect(
        container.querySelector('input[name="lock-in-pls-intent-query"]'),
      ).toBeNull();

      // 2. Fill takeaway and click Save -> enters Stage B export view without closing tab
      const takeawayInput = container.querySelector(
        '#lock-in-pls-wrapup-input',
      ) as HTMLInputElement;
      expect(takeawayInput).not.toBeNull();
      await act(async () => {
        setInputValue(takeawayInput, '补齐参考地后仿真收敛');
      });

      const saveWrapBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('保存并生成笔记'),
      );
      expect(saveWrapBtn).toBeDefined();
      await act(async () => {
        saveWrapBtn!.click();
      });

      expect(container.textContent).toContain('笔记已保存至最近记录');
      expect(container.textContent).toContain('补齐参考地后仿真收敛');
      expect(envSave.tabsRemove).not.toHaveBeenCalled();

      // 3. Click "完成关闭" -> stays on startup-prompt.html and smoothly reveals startup IntentCard!
      const closeExportBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.includes('完成关闭'));
      expect(closeExportBtn).toBeDefined();
      await act(async () => {
        closeExportBtn!.click();
      });

      expect(envSave.tabsRemove).not.toHaveBeenCalled();
      const startupIntentInput = container.querySelector(
        'input[name="lock-in-pls-intent-query"]',
      ) as HTMLInputElement;
      expect(startupIntentInput).not.toBeNull();

      // 4. Now user enters today's new intent and starts focus -> closes startup-prompt tab
      await act(async () => {
        setInputValue(startupIntentInput, '今天编写 Phase 7 验收单测');
      });
      const startFocusBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.includes('开始专注'));
      await act(async () => {
        startFocusBtn!.click();
      });

      expect(
        envSave.sentMessages.map((m) => m.type),
      ).toEqual(['GET_STATE', 'COMPLETE_FOCUS', 'START_FOCUS']);
      expect(envSave.tabsRemove).toHaveBeenCalledWith(77);

      await act(async () => {
        root.unmount();
      });
      container.remove();
      activeRoots.pop();

      // Case B: Skipping WrapUpModal also smoothly transitions to startup IntentCard without closing tab prematurely
      const envSkip = installMockChromeEnv({
        initialRuntimeState: {
          mode: 'idle',
          pendingStartupPrompt: true,
          pendingWrapUpSession: pendingSession,
        },
      });
      envSkip.sendMessage.mockImplementation(
        async (msg: BackgroundRequestMessage) => {
          envSkip.sentMessages.push(msg);
          if (msg.type === 'GET_STATE') {
            return {
              ok: true,
              data: {
                runtimeState: {
                  mode: 'idle' as const,
                  pendingStartupPrompt: true,
                  pendingWrapUpSession: pendingSession,
                },
                settings: structuredClone(DEFAULT_USER_SETTINGS),
              },
            };
          }
          if (msg.type === 'COMPLETE_FOCUS') {
            const nextState: RuntimeState = {
              mode: 'idle',
              pendingStartupPrompt: true,
            };
            envSkip.emitRuntimeStateChange(nextState);
            return { ok: true, data: { runtimeState: nextState } };
          }
          return { ok: true, data: { runtimeState: { mode: 'idle' as const } } };
        },
      );

      const skipMount = mountInDom(<StartupPromptApp />);
      await act(async () => {
        skipMount.root.render(<StartupPromptApp />);
      });
      expect(skipMount.container.textContent).toContain('昨晚未收尾的电路仿真排查');

      const skipWrapBtn = Array.from(
        skipMount.container.querySelectorAll('button'),
      ).find((b) => b.textContent?.includes('跳过直接结束'));
      expect(skipWrapBtn).toBeDefined();
      await act(async () => {
        skipWrapBtn!.click();
      });

      expect(envSkip.tabsRemove).not.toHaveBeenCalled();
      expect(
        skipMount.container.querySelector(
          'input[name="lock-in-pls-intent-query"]',
        ),
      ).not.toBeNull();
    });

    it('renders queued wrap-up sessions [B, A] sequentially in Popup (preserving B Stage B export view until closed, and advancing immediately on skip)', async () => {
      const sessionA = createSessionFixture({
        id: 'sess-queue-a',
        intent: '旧专注会话 A：查电源纹波',
        onTrackRefs: [
          {
            title: 'LDO 纹波抑制应用笔记',
            url: 'https://example.com/ldo-psrr',
            visitedAt: 1_700_000_050_000,
          },
        ],
      });
      const sessionB = createSessionFixture({
        id: 'sess-queue-b',
        intent: '新专注会话 B：看示波器探头校准',
        onTrackRefs: [
          {
            title: '10x 无源探头补偿步骤',
            url: 'https://example.com/probe-cal',
            visitedAt: 1_700_001_050_000,
          },
        ],
      });

      let currentQueue: SessionState[] = [sessionB, sessionA];
      const buildState = (): RuntimeState => ({
        mode: 'idle',
        ...(currentQueue.length > 0
          ? {
              pendingWrapUpSession: currentQueue[0],
              pendingWrapUpQueue: [...currentQueue],
            }
          : {}),
      });

      const envPopup = installMockChromeEnv({
        initialRuntimeState: buildState(),
      });
      envPopup.sendMessage.mockImplementation(
        async (msg: BackgroundRequestMessage) => {
          envPopup.sentMessages.push(msg);
          if (msg.type === 'GET_STATE') {
            return {
              ok: true,
              data: {
                runtimeState: buildState(),
                settings: structuredClone(DEFAULT_USER_SETTINGS),
              },
            };
          }
          if (msg.type === 'GET_SESSION_LOGS') {
            return { ok: true, data: { logs: [] } };
          }
          if (msg.type === 'COMPLETE_FOCUS') {
            const targetId =
              msg.payload.sessionSnapshot?.id ?? currentQueue[0]?.id;
            const target =
              currentQueue.find((s) => s.id === targetId) ??
              msg.payload.sessionSnapshot;
            currentQueue = currentQueue.filter((s) => s.id !== targetId);
            const nextState = buildState();
            envPopup.emitRuntimeStateChange(nextState);
            return {
              ok: true,
              data: {
                runtimeState: nextState,
                ...(!msg.payload.skipWrapUp && target
                  ? {
                      log: {
                        id: target.id,
                        intent: target.intent,
                        startedAt: target.startedAt,
                        endedAt: target.startedAt + 900_000,
                        durationMin: 15,
                        takeaway: msg.payload.takeaway ?? '',
                        refs: msg.payload.refs ?? [],
                        nudgeCount: target.nudgeCount,
                      } satisfies SessionLog,
                    }
                  : {}),
              },
            };
          }
          return { ok: true, data: { runtimeState: buildState() } };
        },
      );

      const { container, root } = mountInDom(<PopupApp />);
      await act(async () => {
        root.render(<PopupApp />);
      });

      // 1. Shows head of queue (Session B) first
      expect(container.textContent).toContain('新专注会话 B：看示波器探头校准');

      // 2. Save Session B -> MUST stay on Session B's Stage B Markdown export view until user clicks "完成关闭"
      const inputB = container.querySelector(
        '#lock-in-pls-wrapup-input',
      ) as HTMLInputElement;
      await act(async () => {
        setInputValue(inputB, '调平 1kHz 方波补偿电容');
      });
      const saveBtnB = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('保存并生成笔记'),
      );
      await act(async () => {
        saveBtnB!.click();
      });

      expect(container.textContent).toContain('笔记已保存至最近记录');
      expect(container.textContent).toContain('调平 1kHz 方波补偿电容');
      expect(container.textContent).not.toContain('旧专注会话 A：查电源纹波');

      // 3. Click "完成关闭" on Session B -> smoothly advances to Session A!
      const closeBtnB = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('完成关闭'),
      );
      await act(async () => {
        closeBtnB!.click();
      });

      expect(container.textContent).toContain('旧专注会话 A：查电源纹波');
      expect(container.textContent).toContain('LDO 纹波抑制应用笔记');

      // 4. Skip Session A -> queue becomes empty -> returns to idle Popup panel
      const skipBtnA = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('跳过直接结束'),
      );
      await act(async () => {
        skipBtnA!.click();
      });

      expect(container.textContent).not.toContain('旧专注会话 A：查电源纹波');
      expect(container.textContent).toContain('开始专注');
    });
  });

  describe('[Phase 8] Three-state StatusPill & IntentCard current-page quick chip', () => {
    it('renders idle StatusPill ("未锁定意图"), shows hover guidance, calls onOpenIntentCard on body click, and persists collapse/expand + collapsed corner drag', async () => {
      vi.useFakeTimers();
      Object.defineProperty(window, 'innerWidth', {
        value: 1280,
        configurable: true,
      });
      Object.defineProperty(window, 'innerHeight', {
        value: 800,
        configurable: true,
      });

      const onOpenIntentCard = vi.fn();
      const onCollapsedChange = vi.fn();
      const onCornerChange = vi.fn();

      const { container, root } = mountInDom(
        <StatusPill
          runtimeState={{ mode: 'idle' }}
          collapsed={false}
          corner="bottom-right"
          onOpenIntentCard={onOpenIntentCard}
          onCollapsedChange={onCollapsedChange}
          onCornerChange={onCornerChange}
        />,
      );

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{ mode: 'idle' }}
            collapsed={false}
            corner="bottom-right"
            onOpenIntentCard={onOpenIntentCard}
            onCollapsedChange={onCollapsedChange}
            onCornerChange={onCornerChange}
          />,
        );
      });

      expect(container.textContent).toContain('未锁定意图');

      // Hover displays exact guidance tooltip (React onMouseEnter synthesizes from bubbling mouseover)
      const pillWrapper = container.firstElementChild as HTMLElement;
      await act(async () => {
        pillWrapper.dispatchEvent(
          new window.MouseEvent('mouseover', { bubbles: true }),
        );
      });
      expect(container.textContent).toContain(
        '当前未锁定专注意图 · 点击快速锁定或按 ⌥⇧L',
      );

      // Clicking main idle capsule body directly triggers onOpenIntentCard
      const mainBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('未锁定意图'),
      )!;
      await act(async () => {
        mainBtn.click();
      });
      expect(onOpenIntentCard).toHaveBeenCalledTimes(1);

      // Clicking right collapse button calls onCollapsedChange(true) without triggering onOpenIntentCard
      const collapseBtn = container.querySelector(
        'button[aria-label="收起状态条为圆点"]',
      ) as HTMLButtonElement;
      expect(collapseBtn).not.toBeNull();
      await act(async () => {
        collapseBtn.click();
      });
      expect(onCollapsedChange).toHaveBeenCalledWith(true);
      expect(onOpenIntentCard).toHaveBeenCalledTimes(1);

      // Re-render in controlled collapsed=true state -> renders 14px amber minimal dot
      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{ mode: 'idle' }}
            collapsed={true}
            corner="bottom-right"
            onOpenIntentCard={onOpenIntentCard}
            onCollapsedChange={onCollapsedChange}
            onCornerChange={onCornerChange}
          />,
        );
      });

      const dotBtn = container.querySelector(
        'button[aria-label="展开状态胶囊：未锁定意图"]',
      ) as HTMLButtonElement;
      expect(dotBtn).not.toBeNull();
      expect(dotBtn.className).toContain('h-[14px]');
      expect(dotBtn.querySelector('span')?.className).toContain('bg-amber-400');

      // Dragging the collapsed 14px dot to top-left snaps corner WITHOUT expanding
      pillWrapper.getBoundingClientRect = () =>
        ({
          left: 1240,
          top: 760,
          right: 1254,
          bottom: 774,
          width: 14,
          height: 14,
          x: 1240,
          y: 760,
          toJSON: () => ({}),
        }) as DOMRect;

      onCollapsedChange.mockClear();
      await act(async () => {
        dotBtn.dispatchEvent(
          new window.PointerEvent('pointerdown', {
            button: 0,
            clientX: 1247,
            clientY: 767,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointermove', {
            clientX: 36,
            clientY: 36,
            bubbles: true,
          }),
        );
        window.dispatchEvent(
          new window.PointerEvent('pointerup', {
            clientX: 36,
            clientY: 36,
            bubbles: true,
          }),
        );
      });
      expect(onCornerChange).toHaveBeenCalledWith('top-left');
      expect(onCollapsedChange).not.toHaveBeenCalled();

      // Advance past 80ms suppressClick window, then single-click collapsed dot -> expands!
      await act(async () => {
        vi.advanceTimersByTime(100);
        dotBtn.click();
      });
      expect(onCollapsedChange).toHaveBeenCalledWith(false);
    });

    it('renders leisure StatusPill countdown & until_end_of_day variants, fires onTimerExpired, and triggers leisure micro-menu actions', async () => {
      vi.useFakeTimers();
      const baseNow = 1_700_000_000_000;
      vi.setSystemTime(baseNow);

      const onEndLeisureToFocus = vi.fn(async () => undefined);
      const onEndLeisureToIdle = vi.fn(async () => undefined);
      const onCollapsedChange = vi.fn();
      const onTimerExpired = vi.fn();

      const { container, root } = mountInDom(
        <StatusPill
          runtimeState={{
            mode: 'leisure',
            leisureEndAt: baseNow + 3_000,
          }}
          collapsed={false}
          onEndLeisureToFocus={onEndLeisureToFocus}
          onEndLeisureToIdle={onEndLeisureToIdle}
          onCollapsedChange={onCollapsedChange}
          onTimerExpired={onTimerExpired}
        />,
      );

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{
              mode: 'leisure',
              leisureEndAt: baseNow + 3_000,
            }}
            collapsed={false}
            onEndLeisureToFocus={onEndLeisureToFocus}
            onEndLeisureToIdle={onEndLeisureToIdle}
            onCollapsedChange={onCollapsedChange}
            onTimerExpired={onTimerExpired}
          />,
        );
      });

      expect(container.textContent).toContain('休闲中 · 00:03');

      // Open leisure micro-menu and verify all 3 actions
      const mainPillBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('休闲中 ·'),
      )!;
      await act(async () => {
        mainPillBtn.click();
      });

      const endToFocusBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.trim() === '结束休闲并开启专注');
      const endToIdleBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.trim() === '返回空闲');
      const collapseMenuBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.trim() === '折叠为小圆点');

      expect(endToFocusBtn).toBeDefined();
      expect(endToIdleBtn).toBeDefined();
      expect(collapseMenuBtn).toBeDefined();

      await act(async () => {
        endToFocusBtn!.click();
      });
      expect(onEndLeisureToFocus).toHaveBeenCalledTimes(1);

      // Re-open menu and test "返回空闲" and "折叠为小圆点"
      await act(async () => {
        mainPillBtn.click();
      });
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent?.trim() === '返回空闲')!
          .click();
      });
      expect(onEndLeisureToIdle).toHaveBeenCalledTimes(1);

      await act(async () => {
        mainPillBtn.click();
      });
      await act(async () => {
        Array.from(container.querySelectorAll('button'))
          .find((b) => b.textContent?.trim() === '折叠为小圆点')!
          .click();
      });
      expect(onCollapsedChange).toHaveBeenCalledWith(true);

      // Advance countdown past 3 seconds -> fires onTimerExpired once
      await act(async () => {
        vi.advanceTimersByTime(3_500);
      });
      expect(onTimerExpired).toHaveBeenCalledTimes(1);

      // Verify until_end_of_day display and collapsed three-state dot colors (focusing emerald vs leisure sky)
      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{
              mode: 'leisure',
              leisureEndAt: baseNow + 7_200_000,
              leisureLabel: 'until_end_of_day',
            }}
            collapsed={false}
          />,
        );
      });
      expect(container.textContent).toContain('休闲中 · 今日结束前');

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{
              mode: 'leisure',
              leisureEndAt: baseNow + 7_200_000,
              leisureLabel: 'until_end_of_day',
            }}
            collapsed={true}
          />,
        );
      });
      expect(container.querySelector('button span')?.className).toContain(
        'bg-sky-300',
      );

      await act(async () => {
        root.render(
          <StatusPill
            runtimeState={{
              mode: 'focusing',
              session: createSessionFixture(),
            }}
            collapsed={true}
          />,
        );
      });
      expect(container.querySelector('button span')?.className).toContain(
        'bg-emerald-400',
      );
    });

    it('renders IntentCard source="pill" with dismissible controls, leisure exit, and clickable currentPageSuggestion emerald chip for 0.5s focus lock', async () => {
      const onStartFocus = vi.fn(async () => undefined);
      const onStartLeisure = vi.fn(async () => undefined);
      const onDismiss = vi.fn();

      const { container, root } = mountInDom(
        <IntentCard
          source="pill"
          mode="start"
          currentPageSuggestion="CS101 Week 5 Slides"
          suggestions={['CS101 Week 5 Slides', '查技术报错', '看课程视频']}
          onStartFocus={onStartFocus}
          onStartLeisure={onStartLeisure}
          onDismiss={onDismiss}
        />,
      );

      await act(async () => {
        root.render(
          <IntentCard
            source="pill"
            mode="start"
            currentPageSuggestion="CS101 Week 5 Slides"
            suggestions={['CS101 Week 5 Slides', '查技术报错', '看课程视频']}
            onStartFocus={onStartFocus}
            onStartLeisure={onStartLeisure}
            onDismiss={onDismiss}
          />,
        );
      });

      // 1. Pinned emerald chip renders at top and deduplicates identical historical suggestion
      const quickChip = container.querySelector(
        '[data-testid="current-page-intent-chip"]',
      ) as HTMLButtonElement;
      expect(quickChip).not.toBeNull();
      expect(quickChip.textContent).toBe('当前页：CS101 Week 5 Slides');

      const exactDuplicateButtons = Array.from(
        container.querySelectorAll('button'),
      ).filter((b) => b.textContent?.trim() === 'CS101 Week 5 Slides');
      expect(exactDuplicateButtons).toHaveLength(0);

      // 2. Leisure exit is rendered in source="pill"
      expect(container.textContent).toContain('现在只想休息一下？');

      // 3. Clicking current-page quick chip fills input cleanly and allows immediate Enter submission
      const input = container.querySelector(
        'input[name="lock-in-pls-intent-query"]',
      ) as HTMLInputElement;
      await act(async () => {
        quickChip.click();
      });
      expect(input.value).toBe('CS101 Week 5 Slides');

      await act(async () => {
        input.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Enter',
            isComposing: false,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onStartFocus).toHaveBeenCalledWith(
        'CS101 Week 5 Slides',
        undefined,
      );

      // 4. Pressing Escape dismisses source="pill" IntentCard
      await act(async () => {
        window.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);

      // 5. Switch mode or standalone startup mode does NOT render currentPageSuggestion chip
      await act(async () => {
        root.render(
          <IntentCard
            source="shortcut"
            mode="switch"
            currentPageSuggestion="CS101 Week 5 Slides"
            suggestions={['查技术报错']}
            onStartFocus={onStartFocus}
            onSwitchIntent={async () => undefined}
            onStartLeisure={onStartLeisure}
            onDismiss={onDismiss}
          />,
        );
      });
      expect(
        container.querySelector('[data-testid="current-page-intent-chip"]'),
      ).toBeNull();
    });

    it('[Phase 8.6] hides × button and blocks backdrop click, Escape, and ⌥⇧L dismiss on source="startup" IntentCard (showing gentle shake hint), while exiting cleanly on explicit "这次先跳过" click', async () => {
      const onStartFocus = vi.fn(async () => undefined);
      const onStartLeisure = vi.fn(async () => undefined);
      const onDismiss = vi.fn();
      const onShortcutToggle = vi.fn();

      const { container, root } = mountInDom(
        <IntentCard
          source="startup"
          mode="start"
          currentPageSuggestion="CS101 Week 5 Slides"
          suggestions={['查技术报错']}
          onStartFocus={onStartFocus}
          onStartLeisure={onStartLeisure}
          onDismiss={onDismiss}
          onShortcutToggle={onShortcutToggle}
        />,
      );

      await act(async () => {
        root.render(
          <IntentCard
            source="startup"
            mode="start"
            currentPageSuggestion="CS101 Week 5 Slides"
            suggestions={['查技术报错']}
            onStartFocus={onStartFocus}
            onStartLeisure={onStartLeisure}
            onDismiss={onDismiss}
            onShortcutToggle={onShortcutToggle}
          />,
        );
      });

      // 1. Top-right × close button MUST NOT render on source="startup"
      expect(
        container.querySelector('button[aria-label="关闭窗口"]'),
      ).toBeNull();
      expect(
        container.querySelector('button[aria-label="这次先跳过"]'),
      ).toBeNull();

      const dialogBackdrop = container.querySelector(
        '[role="dialog"]',
      ) as HTMLElement;
      const input = container.querySelector(
        'input[name="lock-in-pls-intent-query"]',
      ) as HTMLInputElement;
      expect(dialogBackdrop).not.toBeNull();
      expect(input).not.toBeNull();

      // 2. Clicking backdrop blank area MUST NOT dismiss; triggers shake guidance & refocuses input
      input.blur();
      await act(async () => {
        dialogBackdrop.click();
      });
      expect(onDismiss).not.toHaveBeenCalled();
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        '这次先跳过',
      );
      expect(document.activeElement).toBe(input);

      // 3. Pressing Escape or ⌥⇧L MUST NOT dismiss or trigger shortcut close
      await act(async () => {
        window.dispatchEvent(
          new window.KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
          }),
        );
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
      });
      expect(onDismiss).not.toHaveBeenCalled();
      expect(onShortcutToggle).not.toHaveBeenCalled();

      // 4. Clicking explicit bottom "这次先跳过" button cleanly triggers onDismiss
      const explicitSkipBtn = Array.from(
        container.querySelectorAll('button'),
      ).find((b) => b.textContent?.trim() === '这次先跳过');
      expect(explicitSkipBtn).toBeDefined();

      await act(async () => {
        explicitSkipBtn!.click();
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
    });

    it('[M2-04] clicking outer full-page blank area on formal startup-prompt.html triggers gentle shake hint and refocuses intent input without dismissing', async () => {
      const env = installMockChromeEnv({
        initialRuntimeState: {
          mode: 'idle',
          pendingStartupPrompt: true,
        },
      });
      window.location.href =
        'chrome-extension://test-ext-id/startup-prompt.html';

      const { container, root } = mountInDom(<StartupPromptApp />);
      await act(async () => {
        root.render(<StartupPromptApp />);
      });

      const mainEl = container.querySelector('main') as HTMLElement;
      const dialogEl = container.querySelector(
        '[role="dialog"]',
      ) as HTMLElement;
      const cardSurface = container.querySelector(
        '.lip-surface-card',
      ) as HTMLElement;
      const input = container.querySelector(
        'input[name="lock-in-pls-intent-query"]',
      ) as HTMLInputElement;

      expect(mainEl).not.toBeNull();
      expect(dialogEl).not.toBeNull();
      expect(cardSurface).not.toBeNull();
      expect(input).not.toBeNull();
      expect(container.querySelector('[role="status"]')).toBeNull();

      // 1. Clicking inside the card (e.g. "30m" duration option) must NOT trigger gate shake hint
      const duration30Btn = Array.from(
        cardSurface.querySelectorAll('button[role="radio"]'),
      ).find((b) => b.textContent?.trim() === '30m') as HTMLButtonElement;
      expect(duration30Btn).toBeDefined();
      await act(async () => {
        duration30Btn.click();
      });
      expect(container.querySelector('[role="status"]')).toBeNull();

      // 2. Blur input, then click outer <main> full-page blank area outside the 444px card -> shakes, shows status hint, and refocuses input!
      input.blur();
      expect(document.activeElement).not.toBe(input);

      await act(async () => {
        mainEl.click();
      });

      expect(document.activeElement).toBe(input);
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        '这次先跳过',
      );
      expect(
        env.sentMessages.some((m) => m.type === 'DISMISS_STARTUP_PROMPT'),
      ).toBe(false);
      expect(env.tabsRemove).not.toHaveBeenCalled();

      // 3. Blur input again, then click standalone [role="dialog"] wrapper directly -> also refocuses input & keeps hint without dismissing
      input.blur();
      expect(document.activeElement).not.toBe(input);

      await act(async () => {
        dialogEl.click();
      });

      expect(document.activeElement).toBe(input);
      expect(container.querySelector('[role="status"]')?.textContent).toContain(
        '这次先跳过',
      );
      expect(
        env.sentMessages.some((m) => m.type === 'DISMISS_STARTUP_PROMPT'),
      ).toBe(false);
    });
  });
});
