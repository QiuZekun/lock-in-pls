import {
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
  syncExtensionBadge,
  testApiConnection,
} from '../src/core/session-engine';
import { getSessionLogs } from '../src/core/storage';
import type {
  BackgroundRequestMessage,
  ContentUiCommandMessage,
  MessageEnvelope,
} from '../src/types/messages';
import type { RuntimeState } from '../src/types/state';

function isHttpTabUrl(url: string | undefined): boolean {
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

async function initializeServiceWorkerState(): Promise<void> {
  const { runtimeState, expired } = await reconcileExpiredState();
  await syncExtensionBadge(runtimeState);
  if (expired) {
    await broadcastRuntimeState(runtimeState);
  }
}

async function dispatchBackgroundRequest(
  message: BackgroundRequestMessage,
): Promise<unknown> {
  switch (message.type) {
    case 'GET_STATE': {
      const { snapshot, expired } = await getStateSnapshot();
      if (expired) {
        void broadcastRuntimeState(snapshot.runtimeState);
      }
      return snapshot;
    }

    case 'GET_SESSION_LOGS': {
      const logs = await getSessionLogs();
      return { logs };
    }

    case 'START_FOCUS': {
      const runtimeState = await startFocus(
        message.payload.intent,
        message.payload.durationMin,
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
      void broadcastRuntimeState(result.runtimeState);
      return result;
    }

    case 'CANCEL_FOCUS': {
      const runtimeState = await cancelFocus();
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'START_LEISURE': {
      const runtimeState = await startLeisure(message.payload.durationMin);
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'END_LEISURE': {
      const runtimeState = await endLeisure();
      void broadcastRuntimeState(runtimeState);
      return { runtimeState };
    }

    case 'CHECK_IDLE_HIGH_RISK': {
      const { shouldPromptIntent, matchedDomain, expired, runtimeState } =
        await checkIdleHighRisk(message.payload.url);
      if (expired) {
        void broadcastRuntimeState(runtimeState);
      }
      return {
        shouldPromptIntent,
        ...(matchedDomain ? { matchedDomain } : {}),
      };
    }

    case 'TEST_API_CONNECTION': {
      return testApiConnection(message.payload.api);
    }

    default: {
      throw new Error(`暂不支持的消息类型: ${(message as { type: string }).type}`);
    }
  }
}

export default defineBackground(() => {
  void initializeServiceWorkerState();

  chrome.runtime.onInstalled.addListener(() => {
    void initializeServiceWorkerState();
  });

  chrome.runtime.onStartup.addListener(() => {
    void initializeServiceWorkerState();
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    void (async () => {
      const { runtimeState, expired } = await handleSessionAlarm(alarm.name);
      if (expired) {
        await broadcastRuntimeState(runtimeState);
      }
    })();
  });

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
      _sender: chrome.runtime.MessageSender,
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
