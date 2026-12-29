import { isPrivacyUrl } from '../src/core/privacy';
import {
  backToWork,
  cancelFocus,
  checkIdleHighRisk,
  clearDeliveredWrapUpTab,
  completeFocus,
  dismissStartupPrompt,
  dispatchExpiredFocusWrapUp,
  endLeisure,
  evaluatePageCheck,
  getStateSnapshot,
  handleBrowserStartup,
  handleSessionAlarm,
  handleSoftNudgeExpired,
  handleTabRemoved,
  handleWindowCreated,
  handleWindowRemoved,
  reconcileExpiredState,
  resolveIsNormalWindow,
  retryPendingStartupPageIfNeeded,
  snoozeCurrentPage,
  startFocus,
  startLeisure,
  switchIntent,
  syncExtensionBadge,
  testApiConnection,
  whitelistCurrentPage,
} from '../src/core/session-engine';
import {
  getRuntimeState,
  getSessionLogs,
  getUserSettings,
  onUserSettingsChanged,
  updateUserSettings,
} from '../src/core/storage';
import type {
  BackgroundRequestMessage,
  ContentUiCommandMessage,
  MessageEnvelope,
} from '../src/types/messages';
import type { RuntimeState, SessionState } from '../src/types/state';

const HISTORY_NOTIFY_DEDUP_MS = 250;

function isHttpTabUrl(url: string | undefined): url is string {
  return Boolean(url && (url.startsWith('http://') || url.startsWith('https://')));
}

async function sendTabUiCommand(
  tabId: number,
  command: ContentUiCommandMessage,
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, command);
  } catch {
    // Content script may not be loaded on restricted or discarded tabs
  }
}

async function broadcastRuntimeState(runtimeState: RuntimeState): Promise<void> {
  if (!chrome.tabs?.query) return;
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(
      tabs
        .filter((tab): tab is chrome.tabs.Tab & { id: number } =>
          typeof tab.id === 'number' && isHttpTabUrl(tab.url),
        )
        .map((tab) =>
          sendTabUiCommand(tab.id, {
            type: 'UI_SYNC_STATE',
            payload: { runtimeState },
          }),
        ),
    );
  } catch {
    // Ignore tab query errors
  }
}

async function syncExpiredStateAndPendingWrapUp(
  runtimeState: RuntimeState,
  expired: boolean,
  expiredFocusSession?: SessionState,
  preferredTabId?: number,
): Promise<void> {
  if (expired) {
    await broadcastRuntimeState(runtimeState);
  }
  const pendingWrapUp =
    runtimeState.mode === 'idle'
      ? (runtimeState.pendingWrapUpSession ??
        (expired ? expiredFocusSession : undefined))
      : undefined;
  if (pendingWrapUp) {
    await dispatchExpiredFocusWrapUp(pendingWrapUp, preferredTabId);
  }
}

async function initializeServiceWorkerState(): Promise<void> {
  const { runtimeState, expired, expiredFocusSession } =
    await reconcileExpiredState();
  await syncExtensionBadge(runtimeState);
  await syncExpiredStateAndPendingWrapUp(
    runtimeState,
    expired,
    expiredFocusSession,
  );
}

export async function dispatchBackgroundRequest(
  message: BackgroundRequestMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (message.type) {
    case 'GET_STATE': {
      const { snapshot, expired, expiredFocusSession } =
        await getStateSnapshot();
      void syncExpiredStateAndPendingWrapUp(
        snapshot.runtimeState,
        expired,
        expiredFocusSession,
        sender.tab?.id,
      );
      return snapshot;
    }

    case 'GET_SESSION_LOGS': {
      const logs = await getSessionLogs();
      return { logs };
    }

    case 'START_FOCUS': {
      let originTabId: number | undefined;
      let originUrl: string | undefined;

      if (
        typeof sender.tab?.id === 'number' &&
        isHttpTabUrl(sender.tab.url)
      ) {
        originTabId = sender.tab.id;
        originUrl = sender.tab.url;
      } else if (
        (!sender.tab || !sender.tab.url) &&
        typeof chrome.tabs?.query === 'function'
      ) {
        try {
          const [activeTab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          if (
            activeTab &&
            typeof activeTab.id === 'number' &&
            isHttpTabUrl(activeTab.url)
          ) {
            originTabId = activeTab.id;
            originUrl = activeTab.url;
          }
        } catch {
          // Ignore tab query errors and proceed without initial anchor
        }
      }

      const runtimeState = await startFocus(
        message.payload.intent,
        message.payload.durationMin,
        Date.now(),
        {
          tabId: originTabId,
          url: originUrl,
          originSource: message.payload.originSource,
        },
      );
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'SWITCH_INTENT': {
      const runtimeState = await switchIntent(message.payload.intent);
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'COMPLETE_FOCUS': {
      const result = await completeFocus(message.payload);
      void (async () => {
        await broadcastRuntimeState(result.runtimeState);
        await syncExpiredStateAndPendingWrapUp(
          result.runtimeState,
          false,
          undefined,
          sender.tab?.id,
        );
      })();
      return result;
    }

    case 'CANCEL_FOCUS': {
      const runtimeState = await cancelFocus();
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'START_LEISURE': {
      const runtimeState = await startLeisure(message.payload);
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'END_LEISURE': {
      const runtimeState = await endLeisure();
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'DISMISS_STARTUP_PROMPT': {
      const runtimeState = await dismissStartupPrompt();
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'CHECK_IDLE_HIGH_RISK': {
      const isNormalWindow = await resolveIsNormalWindow(sender.tab?.windowId);
      const {
        shouldPromptIntent,
        matchedDomain,
        shouldPromptStartup,
        expired,
        runtimeState,
        expiredFocusSession,
      } = await checkIdleHighRisk(message.payload.url, { isNormalWindow });
      void syncExpiredStateAndPendingWrapUp(
        runtimeState,
        expired,
        expiredFocusSession,
        sender.tab?.id,
      );
      return {
        shouldPromptIntent,
        ...(matchedDomain ? { matchedDomain } : {}),
        ...(shouldPromptStartup ? { shouldPromptStartup: true } : {}),
      };
    }

    case 'CHECK_PAGE': {
      return evaluatePageCheck(sender.tab?.id, message.payload);
    }

    case 'SOFT_NUDGE_EXPIRED': {
      const { shouldShowShield, canReloadPortal } =
        await handleSoftNudgeExpired(sender.tab?.id, message.payload);
      return {
        shouldShowShield,
        ...(canReloadPortal !== undefined ? { canReloadPortal } : {}),
      };
    }

    case 'BACK_TO_WORK': {
      const { strategy, targetUrl, targetTabId } = await backToWork(
        sender.tab?.id,
        message.payload,
      );
      return {
        strategy,
        ...(targetUrl ? { targetUrl } : {}),
        ...(targetTabId !== undefined ? { targetTabId } : {}),
      };
    }

    case 'WHITELIST_CURRENT_PAGE': {
      const result = await whitelistCurrentPage(
        sender.tab?.id,
        message.payload,
      );
      if (typeof sender.tab?.id === 'number') {
        void sendTabUiCommand(sender.tab.id, {
          type: 'UI_DISMISS_INTERVENTION',
        });
      }
      return result;
    }

    case 'SNOOZE_CURRENT_PAGE': {
      const result = await snoozeCurrentPage(sender.tab?.id, message.payload);
      if (typeof sender.tab?.id === 'number') {
        void sendTabUiCommand(sender.tab.id, {
          type: 'UI_DISMISS_INTERVENTION',
        });
      }
      return result;
    }

    case 'TEST_API_CONNECTION': {
      return testApiConnection(message.payload.api);
    }

    case 'UPDATE_USER_SETTINGS': {
      const settings = await updateUserSettings(message.payload.patch);
      return { settings };
    }

    default: {
      throw new Error(`暂不支持的消息类型: ${(message as { type: string }).type}`);
    }
  }
}

export default defineBackground(() => {
  const recentHistoryNotify = new Map<number, { url: string; at: number }>();

  void initializeServiceWorkerState();

  chrome.runtime.onInstalled.addListener(() => {
    void initializeServiceWorkerState();
  });

  chrome.runtime.onStartup.addListener(() => {
    void (async () => {
      const { runtimeState, expired, expiredFocusSession } =
        await handleBrowserStartup();
      if (expired || runtimeState.pendingWrapUpSession) {
        await syncExpiredStateAndPendingWrapUp(
          runtimeState,
          expired,
          expiredFocusSession,
        );
      }
      if (!expired && runtimeState.pendingStartupPrompt) {
        await broadcastRuntimeState(runtimeState);
      }
    })();
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    void (async () => {
      const { runtimeState, expired, expiredFocusSession } =
        await handleSessionAlarm(alarm.name);
      if (expired || runtimeState.pendingWrapUpSession) {
        await syncExpiredStateAndPendingWrapUp(
          runtimeState,
          expired,
          expiredFocusSession,
        );
      }
    })();
  });

  // 当用户将开机询问模式切为 'off' 时，立即清除残留 pendingStartupPrompt 并同步前台
  onUserSettingsChanged((next, previous) => {
    if (next.preferences.startupPromptMode === 'off') {
      void (async () => {
        const current = await getRuntimeState();
        if (
          current.pendingStartupPrompt ||
          previous.preferences.startupPromptMode !== 'off'
        ) {
          const updated = await dismissStartupPrompt();
          if (current.pendingStartupPrompt && !updated.pendingStartupPrompt) {
            await broadcastRuntimeState(updated);
          }
        }
      })();
    }
  });

  // macOS 关闭全部普通窗口后重开窗口视作新启动；非零窗口新建保持 N-07 询问页有界重试
  if (chrome.windows?.onRemoved) {
    chrome.windows.onRemoved.addListener((windowId) => {
      void handleWindowRemoved(windowId);
    });
  }

  if (chrome.windows?.onCreated) {
    chrome.windows.onCreated.addListener((win) => {
      void (async () => {
        const res = await handleWindowCreated(win);
        if (res.triggeredZeroWindowStartup && res.startupResult) {
          const { runtimeState, expired, expiredFocusSession } =
            res.startupResult;
          if (expired || runtimeState.pendingWrapUpSession) {
            await syncExpiredStateAndPendingWrapUp(
              runtimeState,
              expired,
              expiredFocusSession,
            );
          }
          if (!expired && runtimeState.pendingStartupPrompt) {
            await broadcastRuntimeState(runtimeState);
          }
        }
      })();
    });
  }

  if (chrome.tabs?.onCreated) {
    chrome.tabs.onCreated.addListener((tab) => {
      void (async () => {
        if (!(await resolveIsNormalWindow(tab?.windowId))) {
          return;
        }
        await retryPendingStartupPageIfNeeded(undefined, {
          ...(typeof tab?.windowId === 'number'
            ? { windowId: tab.windowId }
            : {}),
          windowType: 'normal',
        });
      })();
    });
  }

  // 切 Tab 激活：按需通知当前激活的前台 Tab 同步状态、投递待收尾快照并触发检测
  if (chrome.tabs?.onActivated) {
    chrome.tabs.onActivated.addListener((activeInfo) => {
      void (async () => {
        try {
          const [
            { runtimeState, expired, expiredFocusSession },
            settings,
          ] = await Promise.all([reconcileExpiredState(), getUserSettings()]);

          if (expired || runtimeState.pendingWrapUpSession) {
            await syncExpiredStateAndPendingWrapUp(
              runtimeState,
              expired,
              expiredFocusSession,
              activeInfo.tabId,
            );
            if (expired) {
              return;
            }
          }

          if (
            runtimeState.mode === 'idle' &&
            runtimeState.pendingStartupPrompt &&
            (settings.preferences.startupPromptMode ?? 'first_web_page') ===
              'startup_page'
          ) {
            if (await resolveIsNormalWindow(activeInfo.windowId)) {
              await retryPendingStartupPageIfNeeded(undefined, {
                windowId: activeInfo.windowId,
                windowType: 'normal',
              });
            }
            return;
          }

          if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
            return;
          }

          const tab = await chrome.tabs.get(activeInfo.tabId);
          if (!tab || !isHttpTabUrl(tab.url)) {
            return;
          }

          if (isPrivacyUrl(tab.url, settings.customPrivacyRules)) {
            return;
          }

          await sendTabUiCommand(activeInfo.tabId, {
            type: 'UI_TRIGGER_PAGE_CHECK',
            payload: {
              reason: 'tab_activated',
              url: tab.url,
            },
          });
        } catch {
          // Tab may be closed or inaccessible before get() resolves
        }
      })();
    });
  }

  // SPA History 路由变更监听（仅处理主框架 frameId === 0，避免内嵌 iframe 误触）
  if (chrome.webNavigation?.onHistoryStateUpdated) {
    chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
      if (details.frameId !== 0 || !isHttpTabUrl(details.url)) {
        return;
      }

      const now = Date.now();
      const last = recentHistoryNotify.get(details.tabId);
      if (
        last &&
        last.url === details.url &&
        now - last.at < HISTORY_NOTIFY_DEDUP_MS
      ) {
        return;
      }
      recentHistoryNotify.set(details.tabId, { url: details.url, at: now });

      void (async () => {
        const { runtimeState, expired, expiredFocusSession } =
          await reconcileExpiredState();
        if (expired || runtimeState.pendingWrapUpSession) {
          await syncExpiredStateAndPendingWrapUp(
            runtimeState,
            expired,
            expiredFocusSession,
            details.tabId,
          );
        }

        // 三态（idle / focusing / leisure）下均向主框架 Tab 下发路由变更通知，
        // 确保 SPA 进出隐私路径可秒级卸载与自动恢复（正文采样与 CHECK_PAGE 仍由前端严格限定在 focusing && !isPrivacy）
        await sendTabUiCommand(details.tabId, {
          type: 'UI_TRIGGER_PAGE_CHECK',
          payload: {
            reason: 'history_state_updated',
            url: details.url,
          },
        });
      })();
    });
  }

  // N-05：同 Tab 刷新或跨文档导航提交时释放待收尾卡片投递去重记录，新文档加载后可恢复未完成收尾弹窗
  if (chrome.tabs?.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo.status === 'loading') {
        recentHistoryNotify.delete(tabId);
        clearDeliveredWrapUpTab(tabId);
      }
    });
  }

  if (chrome.webNavigation?.onCommitted) {
    chrome.webNavigation.onCommitted.addListener((details) => {
      if (details.frameId !== 0) {
        return;
      }
      recentHistoryNotify.delete(details.tabId);
      clearDeliveredWrapUpTab(details.tabId);
    });
  }

  if (chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      recentHistoryNotify.delete(tabId);
      clearDeliveredWrapUpTab(tabId);
      void handleTabRemoved(tabId);
    });
  }

  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'toggle-focus') return;

    void (async () => {
      try {
        const [activeTab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (
          activeTab &&
          typeof activeTab.id === 'number' &&
          isHttpTabUrl(activeTab.url)
        ) {
          await sendTabUiCommand(activeTab.id, {
            type: 'UI_OPEN_INTENT_CARD',
            payload: { source: 'shortcut' },
          });
        }
      } catch {
        // Ignore when no eligible active web tab is focused
      }
    })();
  });

  chrome.runtime.onMessage.addListener(
    (
      rawMessage: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: MessageEnvelope<unknown>) => void,
    ) => {
      if (
        typeof rawMessage !== 'object' ||
        rawMessage === null ||
        typeof (rawMessage as { type?: unknown }).type !== 'string'
      ) {
        return false;
      }

      void (async () => {
        try {
          const data = await dispatchBackgroundRequest(
            rawMessage as BackgroundRequestMessage,
            sender,
          );
          sendResponse({ ok: true, data });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : '处理请求时发生未知错误';
          sendResponse({ ok: false, error: message });
        }
      })();

      return true;
    },
  );
});
