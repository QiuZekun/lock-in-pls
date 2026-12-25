import React from 'react';
import ReactDOM, { type Root } from 'react-dom/client';
import { IntentCard } from '../../src/components/IntentCard';
import { StatusPill } from '../../src/components/StatusPill';
import {
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
} from '../../src/constants/defaults';
import { sendBackgroundMessage } from '../../src/core/messaging';
import {
  onRuntimeStateChanged,
  onUserSettingsChanged,
} from '../../src/core/storage';
import type {
  ContentUiCommandMessage,
  StatusPillPayload,
} from '../../src/types/messages';
import type { RuntimeState, UserSettings } from '../../src/types/state';
import { mergeIntentSuggestions } from '../../src/utils/time';
import './style.css';

interface IntentCardUiState {
  open: boolean;
  source: 'shortcut' | 'high_risk_idle';
  matchedDomain?: string;
}

function isInputLikeElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  cssInjectionMode: 'ui',
  main(ctx) {
    let runtimeState: RuntimeState = { ...DEFAULT_RUNTIME_STATE };
    let settings: UserSettings = { ...DEFAULT_USER_SETTINGS };
    let pillOverride: StatusPillPayload | null = null;
    let intentCard: IntentCardUiState = {
      open: false,
      source: 'high_risk_idle',
    };
    // 单页停留期间用户手动关闭/Esc 后不再重复自动弹出高危站意图卡
    let dismissedHighRiskOnPage = false;

    let shadowUi: ShadowRootContentScriptUi<Root> | null = null;
    let reactRoot: Root | null = null;
    let mountQueue: Promise<void> = Promise.resolve();

    const handleStartFocus = async (intent: string, durationMin?: number) => {
      const res = await sendBackgroundMessage({
        type: 'START_FOCUS',
        payload: {
          intent,
          ...(durationMin !== undefined ? { durationMin } : {}),
        },
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      runtimeState = res.data.runtimeState;
      intentCard = { ...intentCard, open: false };
      scheduleUiSync();
    };

    const handleStartLeisure = async (durationMin: number) => {
      const res = await sendBackgroundMessage({
        type: 'START_LEISURE',
        payload: { durationMin },
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      runtimeState = res.data.runtimeState;
      intentCard = { ...intentCard, open: false };
      scheduleUiSync();
    };

    const handleSwitchIntent = async (nextIntent: string) => {
      const res = await sendBackgroundMessage({
        type: 'SWITCH_INTENT',
        payload: { intent: nextIntent },
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      runtimeState = res.data.runtimeState;
      pillOverride = null;
      scheduleUiSync();
    };

    const handleCompleteFocus = async () => {
      // Phase 1: 直接调用 COMPLETE_FOCUS 正常结束并回到 idle，留给 Phase 4 接管收尾弹窗
      const res = await sendBackgroundMessage({
        type: 'COMPLETE_FOCUS',
        payload: { skipWrapUp: true },
      });
      if (res.ok) {
        runtimeState = res.data.runtimeState;
        pillOverride = null;
        scheduleUiSync();
      }
    };

    const handleCancelFocus = async () => {
      const res = await sendBackgroundMessage({ type: 'CANCEL_FOCUS' });
      if (res.ok) {
        runtimeState = res.data.runtimeState;
        pillOverride = null;
        scheduleUiSync();
      }
    };

    const handleDismissIntentCard = () => {
      if (intentCard.source === 'high_risk_idle') {
        dismissedHighRiskOnPage = true;
      }
      intentCard = { ...intentCard, open: false };
      scheduleUiSync();
    };

    const handleTimerExpired = () => {
      void sendBackgroundMessage({ type: 'GET_STATE' }).then((res) => {
        if (res.ok) {
          runtimeState = res.data.runtimeState;
          settings = res.data.settings;
          scheduleUiSync();
        }
      });
    };

    const renderReactTree = () => {
      if (!reactRoot) return;

      const suggestions = mergeIntentSuggestions(
        settings.recentIntents,
        settings.presetIntents,
      );

      const showPill =
        runtimeState.mode === 'focusing' && Boolean(runtimeState.session);

      reactRoot.render(
        <React.StrictMode>
          {showPill && runtimeState.session && (
            <StatusPill
              session={runtimeState.session}
              indicator={pillOverride?.indicator ?? 'on_track'}
              reason={pillOverride?.reason}
              onSwitchIntent={handleSwitchIntent}
              onCompleteFocus={handleCompleteFocus}
              onCancelFocus={handleCancelFocus}
              onTimerExpired={handleTimerExpired}
            />
          )}
          {intentCard.open && (
            <IntentCard
              source={intentCard.source}
              matchedDomain={intentCard.matchedDomain}
              initialIntent={
                intentCard.source === 'shortcut' && runtimeState.session
                  ? runtimeState.session.intent
                  : ''
              }
              suggestions={suggestions}
              onStartFocus={handleStartFocus}
              onStartLeisure={handleStartLeisure}
              onDismiss={handleDismissIntentCard}
            />
          )}
        </React.StrictMode>,
      );
    };

    const syncUiMount = async () => {
      if (ctx.isInvalid) return;

      const shouldMount =
        (runtimeState.mode === 'focusing' && Boolean(runtimeState.session)) ||
        intentCard.open;

      if (!shouldMount) {
        if (shadowUi) {
          shadowUi.remove();
          shadowUi = null;
          reactRoot = null;
        }
        return;
      }

      if (!shadowUi) {
        shadowUi = await createShadowRootUi(ctx, {
          name: 'lock-in-pls-ui',
          position: 'inline',
          anchor: 'body',
          onMount: (shadowContainer) => {
            // 在 React 挂载节点外层兜底拦截所有输入框键盘事件冒泡，杜绝触发宿主页快捷键
            const stopKeyboardPropagation = (event: Event) => {
              if (isInputLikeElement(event.target)) {
                event.stopPropagation();
              }
            };
            shadowContainer.addEventListener('keydown', stopKeyboardPropagation);
            shadowContainer.addEventListener('keyup', stopKeyboardPropagation);
            shadowContainer.addEventListener('keypress', stopKeyboardPropagation);

            const mountEl = document.createElement('div');
            mountEl.setAttribute('data-lock-in-pls-root', 'true');
            shadowContainer.append(mountEl);

            const root = ReactDOM.createRoot(mountEl);
            reactRoot = root;
            return root;
          },
          onRemove: (root) => {
            root?.unmount();
            if (reactRoot === root) {
              reactRoot = null;
            }
          },
        });
        shadowUi.mount();
      }

      renderReactTree();
    };

    const scheduleUiSync = () => {
      mountQueue = mountQueue
        .catch(() => undefined)
        .then(() => syncUiMount());
    };

    const applyIncomingRuntimeState = (nextState: RuntimeState) => {
      const previousMode = runtimeState.mode;
      const previousSessionId = runtimeState.session?.id;
      runtimeState = nextState;

      // 其他标签页或 Popup 已进入专注/休闲态时，自动关闭当前打开的意图声明卡片
      if (nextState.mode !== 'idle' && intentCard.open) {
        if (
          intentCard.source === 'high_risk_idle' ||
          previousMode !== nextState.mode
        ) {
          intentCard = { ...intentCard, open: false };
        }
      }

      if (
        nextState.mode !== 'focusing' ||
        nextState.session?.id !== previousSessionId
      ) {
        pillOverride = null;
      }

      scheduleUiSync();
    };

    // 1. 监听 chrome.storage.onChanged 实时同步多标签页状态与预设列表
    const unsubRuntime = onRuntimeStateChanged((next) => {
      applyIncomingRuntimeState(next);
    });

    const unsubSettings = onUserSettingsChanged((next) => {
      settings = next;
      scheduleUiSync();
    });

    // 2. 监听 Background 主动下发的 UI 指令（快捷键呼出意图卡、状态广播等）
    const handleRuntimeMessage = (rawMessage: unknown) => {
      if (
        typeof rawMessage !== 'object' ||
        rawMessage === null ||
        typeof (rawMessage as { type?: unknown }).type !== 'string'
      ) {
        return;
      }

      const message = rawMessage as ContentUiCommandMessage;

      switch (message.type) {
        case 'UI_SYNC_STATE': {
          applyIncomingRuntimeState(message.payload.runtimeState);
          break;
        }
        case 'UI_OPEN_INTENT_CARD': {
          if (
            message.payload.source === 'high_risk_idle' &&
            dismissedHighRiskOnPage
          ) {
            return;
          }
          intentCard = {
            open: true,
            source: message.payload.source,
            matchedDomain: message.payload.matchedDomain,
          };
          scheduleUiSync();
          break;
        }
        case 'UI_UPDATE_STATUS_PILL': {
          pillOverride = message.payload;
          scheduleUiSync();
          break;
        }
        default:
          break;
      }
    };

    chrome.runtime.onMessage.addListener(handleRuntimeMessage);

    ctx.onInvalidated(() => {
      unsubRuntime();
      unsubSettings();
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      if (shadowUi) {
        shadowUi.remove();
        shadowUi = null;
        reactRoot = null;
      }
    });

    // 3. 初始化：拉取当前全局状态，若处于 idle 态则检查当前页面是否为高危站点
    void (async () => {
      const stateRes = await sendBackgroundMessage({ type: 'GET_STATE' });
      if (ctx.isInvalid) return;

      if (stateRes.ok) {
        runtimeState = stateRes.data.runtimeState;
        settings = stateRes.data.settings;
      }

      if (runtimeState.mode === 'idle' && !dismissedHighRiskOnPage) {
        const checkRes = await sendBackgroundMessage({
          type: 'CHECK_IDLE_HIGH_RISK',
          payload: { url: window.location.href },
        });
        if (ctx.isInvalid) return;

        if (
          checkRes.ok &&
          checkRes.data.shouldPromptIntent &&
          runtimeState.mode === 'idle' &&
          !dismissedHighRiskOnPage
        ) {
          intentCard = {
            open: true,
            source: 'high_risk_idle',
            matchedDomain: checkRes.data.matchedDomain,
          };
        }
      }

      scheduleUiSync();
    })();
  },
});
