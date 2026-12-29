import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IntentCard,
  type IntentCardHandle,
  type StartLeisureRequest,
} from '../../src/components/IntentCard';
import {
  WrapUpModal,
  type WrapUpSaveInput,
} from '../../src/components/WrapUpModal';
import {
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
} from '../../src/constants/defaults';
import { sendBackgroundMessage } from '../../src/core/messaging';
import {
  getRuntimeState,
  getUserSettings,
  onRuntimeStateChanged,
  onUserSettingsChanged,
} from '../../src/core/storage';
import type {
  RuntimeState,
  SessionLog,
  SessionState,
  UserSettings,
} from '../../src/types/state';
import {
  computeSessionDurationMin,
  mergeIntentSuggestions,
} from '../../src/utils/time';

export const PREVIEW_EXIT_DELAY_MS = 320;

export function isStartupPromptPreviewMode(
  search: string = typeof window !== 'undefined' ? window.location.search : '',
): boolean {
  return new URLSearchParams(search).get('preview') === '1';
}

/**
 * 完成表态（专注 / 纯休闲 / 跳过）后退出开机询问页：
 * - 若当前窗口还有其他标签页，直接关闭本页回到原标签页；
 * - 若当前窗口仅剩本页，平滑导航至原生新标签页 chrome://newtab（避免关闭整个浏览器窗口）。
 */
async function exitStartupPromptTab(): Promise<void> {
  try {
    const currentTab =
      typeof chrome !== 'undefined' &&
      typeof chrome.tabs?.getCurrent === 'function'
        ? await chrome.tabs.getCurrent()
        : undefined;

    const windowTabs =
      typeof chrome !== 'undefined' && typeof chrome.tabs?.query === 'function'
        ? typeof currentTab?.windowId === 'number'
          ? await chrome.tabs.query({ windowId: currentTab.windowId })
          : await chrome.tabs.query({ currentWindow: true })
        : [];

    if (windowTabs.length > 1) {
      if (
        typeof currentTab?.id === 'number' &&
        typeof chrome.tabs?.remove === 'function'
      ) {
        await chrome.tabs.remove(currentTab.id);
        return;
      }
      window.close();
      return;
    }

    if (
      windowTabs.length === 1 &&
      typeof currentTab?.id === 'number' &&
      typeof chrome.tabs?.update === 'function'
    ) {
      await chrome.tabs.update(currentTab.id, { url: 'chrome://newtab' });
      return;
    }
  } catch {
    // Fallback below when tabs API is unavailable
  }

  window.close();
}

export function App() {
  const isPreview = useMemo(() => isStartupPromptPreviewMode(), []);
  const [loaded, setLoaded] = useState(false);
  const [, setRuntimeState] = useState<RuntimeState>(DEFAULT_RUNTIME_STATE);
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_USER_SETTINGS);
  const [wrapUpSession, setWrapUpSession] = useState<SessionState | null>(null);
  const [previewFeedback, setPreviewFeedback] = useState<string | null>(null);

  const exitingRef = useRef(false);
  const openedForColdStartupRef = useRef(false);
  const runtimeStateRef = useRef<RuntimeState>(DEFAULT_RUNTIME_STATE);
  const wrapUpSessionRef = useRef<SessionState | null>(null);
  const localSavedWrapUpIdRef = useRef<string | null>(null);
  const previewExitTimerRef = useRef<number | null>(null);
  const intentCardRef = useRef<IntentCardHandle>(null);

  const finishAndExit = useCallback(async () => {
    if (exitingRef.current) return;
    exitingRef.current = true;
    await exitStartupPromptTab();
  }, []);

  const completePreviewDemo = useCallback(
    (feedbackText: string) => {
      if (exitingRef.current || previewExitTimerRef.current !== null) {
        return;
      }
      setPreviewFeedback(feedbackText);
      previewExitTimerRef.current = window.setTimeout(() => {
        previewExitTimerRef.current = null;
        void finishAndExit();
      }, PREVIEW_EXIT_DELAY_MS);
    },
    [finishAndExit],
  );

  useEffect(() => {
    return () => {
      if (previewExitTimerRef.current !== null) {
        window.clearTimeout(previewExitTimerRef.current);
        previewExitTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let mounted = true;

    if (isPreview) {
      // 纯沙盒预览模式：仅只读加载建议标签配置，绝不发送后台状态消息，也不随外部运行态变化自动关闭
      void (async () => {
        try {
          const localSettings = await getUserSettings();
          if (!mounted) return;
          setSettings(localSettings);
        } catch {
          // Fallback to DEFAULT_USER_SETTINGS in restricted environments
        }
        if (mounted) {
          setLoaded(true);
        }
      })();

      const unsubSettings = onUserSettingsChanged((next) => {
        setSettings(next);
      });

      return () => {
        mounted = false;
        unsubSettings();
      };
    }

    const applyRuntimeSnapshot = (nextRuntime: RuntimeState) => {
      runtimeStateRef.current = nextRuntime;
      setRuntimeState(nextRuntime);
      if (nextRuntime.pendingStartupPrompt) {
        openedForColdStartupRef.current = true;
      }
      if (
        wrapUpSessionRef.current &&
        localSavedWrapUpIdRef.current === wrapUpSessionRef.current.id
      ) {
        return;
      }
      if (nextRuntime.pendingWrapUpSession) {
        const pending = nextRuntime.pendingWrapUpSession;
        const resolved =
          wrapUpSessionRef.current?.id === pending.id
            ? wrapUpSessionRef.current
            : pending;
        wrapUpSessionRef.current = resolved;
        setWrapUpSession(resolved);
      } else {
        wrapUpSessionRef.current = null;
        setWrapUpSession(null);
      }
    };

    void (async () => {
      const stateRes = await sendBackgroundMessage({ type: 'GET_STATE' });
      if (!mounted) return;

      if (stateRes.ok) {
        setSettings(stateRes.data.settings);
        applyRuntimeSnapshot(stateRes.data.runtimeState);
      } else {
        const [localSettings, localRuntime] = await Promise.all([
          getUserSettings(),
          getRuntimeState(),
        ]);
        if (!mounted) return;
        setSettings(localSettings);
        applyRuntimeSnapshot(localRuntime);
      }
      setLoaded(true);
    })();

    const unsubSettings = onUserSettingsChanged((next) => {
      setSettings(next);
    });

    const unsubRuntime = onRuntimeStateChanged((next) => {
      applyRuntimeSnapshot(next);
      // 若本页无活跃收尾弹窗，且用户已通过工具栏 Popup 或其他标签页完成开机意图选择，同步自动收起本页
      if (
        wrapUpSessionRef.current === null &&
        openedForColdStartupRef.current &&
        (next.mode !== 'idle' || !next.pendingStartupPrompt)
      ) {
        void finishAndExit();
      }
    });

    return () => {
      mounted = false;
      unsubSettings();
      unsubRuntime();
    };
  }, [finishAndExit, isPreview]);

  const suggestions = useMemo(
    () =>
      mergeIntentSuggestions(settings.recentIntents, settings.presetIntents),
    [settings.presetIntents, settings.recentIntents],
  );

  const handleSaveWrapUp = async ({
    takeaway,
    refs,
    sessionSnapshot,
  }: WrapUpSaveInput): Promise<SessionLog> => {
    localSavedWrapUpIdRef.current = sessionSnapshot.id;
    const res = await sendBackgroundMessage({
      type: 'COMPLETE_FOCUS',
      payload: {
        takeaway,
        refs,
        sessionSnapshot,
      },
    });
    if (!res.ok) {
      localSavedWrapUpIdRef.current = null;
      throw new Error(res.error);
    }
    runtimeStateRef.current = res.data.runtimeState;
    setRuntimeState(res.data.runtimeState);
    if (res.data.log) {
      return res.data.log;
    }
    const endedAt = Date.now();
    return {
      id: sessionSnapshot.id,
      intent: sessionSnapshot.intent,
      startedAt: sessionSnapshot.startedAt,
      endedAt,
      durationMin: computeSessionDurationMin(sessionSnapshot, endedAt),
      takeaway,
      refs,
      nudgeCount: sessionSnapshot.nudgeCount,
    };
  };

  const handleSkipWrapUp = async (sessionSnapshot: SessionState) => {
    localSavedWrapUpIdRef.current = null;
    const res = await sendBackgroundMessage({
      type: 'COMPLETE_FOCUS',
      payload: {
        skipWrapUp: true,
        sessionSnapshot,
      },
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    const nextRuntime = res.data.runtimeState;
    runtimeStateRef.current = nextRuntime;
    setRuntimeState(nextRuntime);
    const nextPending =
      nextRuntime.pendingWrapUpSession &&
      nextRuntime.pendingWrapUpSession.id !== sessionSnapshot.id
        ? nextRuntime.pendingWrapUpSession
        : null;
    wrapUpSessionRef.current = nextPending;
    setWrapUpSession(nextPending);
    if (
      nextPending === null &&
      (nextRuntime.mode !== 'idle' || !nextRuntime.pendingStartupPrompt)
    ) {
      await finishAndExit();
    }
  };

  const handleCloseWrapUp = () => {
    const closedId = wrapUpSessionRef.current?.id;
    localSavedWrapUpIdRef.current = null;
    const currentRuntime = runtimeStateRef.current;
    const nextPending =
      currentRuntime.pendingWrapUpSession &&
      currentRuntime.pendingWrapUpSession.id !== closedId
        ? currentRuntime.pendingWrapUpSession
        : null;
    wrapUpSessionRef.current = nextPending;
    setWrapUpSession(nextPending);
    if (
      nextPending === null &&
      (currentRuntime.mode !== 'idle' ||
        !currentRuntime.pendingStartupPrompt)
    ) {
      void finishAndExit();
    }
  };

  const handleStartFocus = async (intent: string, durationMin?: number) => {
    if (isPreview) {
      completePreviewDemo(
        `预览演示：已模拟开启专注「${intent}」，不会影响当前真实状态，正在关闭预览页...`,
      );
      return;
    }

    const res = await sendBackgroundMessage({
      type: 'START_FOCUS',
      payload: {
        intent,
        ...(durationMin !== undefined ? { durationMin } : {}),
        originSource: 'startup',
      },
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    await finishAndExit();
  };

  const handleStartLeisure = async (options: StartLeisureRequest) => {
    if (isPreview) {
      completePreviewDemo(
        '预览演示：已模拟开启纯休闲，不会影响当前真实状态，正在关闭预览页...',
      );
      return;
    }

    const res = await sendBackgroundMessage({
      type: 'START_LEISURE',
      payload: options,
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    await finishAndExit();
  };

  const handleDismiss = () => {
    if (isPreview) {
      completePreviewDemo(
        '预览演示：已模拟跳过询问，不会影响当前真实状态，正在关闭预览页...',
      );
      return;
    }

    void (async () => {
      await sendBackgroundMessage({ type: 'DISMISS_STARTUP_PROMPT' });
      await finishAndExit();
    })();
  };

  const activeWrapUp = !isPreview ? wrapUpSession : null;

  const handlePageBlankClick = () => {
    if (loaded && activeWrapUp === null) {
      intentCardRef.current?.triggerOutsideShake();
    }
  };

  return (
    <main
      onClick={handlePageBlankClick}
      className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-slate-950 px-4 py-10 text-slate-100"
    >
      {/* 顶部克制的翡翠绿深空氛围柔光 */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 bg-[radial-gradient(ellipse_62%_42%_at_50%_0%,rgba(16,185,129,0.12),transparent_72%)]"
      />

      <div className="relative z-10 flex w-full max-w-[444px] flex-col items-center">
        {/* 品牌顶栏标识 */}
        <div className="mb-5 flex items-center gap-2.5">
          <img
            src="/icon/32.png"
            alt=""
            width={24}
            height={24}
            className="h-6 w-6 shrink-0 rounded-md shadow-sm"
          />
          <span className="text-sm font-semibold tracking-tight text-slate-200">
            lock-in-pls
          </span>
          <span className="text-xs text-slate-500">· 意图专注助手</span>
        </div>

        {/* 预览沙盒模式顶部温和提示条 */}
        {isPreview && (
          <div
            role="status"
            aria-live="polite"
            className="mb-4 w-full rounded-2xl border border-amber-400/35 bg-amber-500/10 px-4 py-2.5 text-center text-xs leading-relaxed text-amber-200"
          >
            <p className="font-medium text-amber-300">
              预览模式 · 操作仅演示交互，不会影响当前专注或休闲状态
            </p>
            {previewFeedback && (
              <p className="mt-1 font-medium text-emerald-300">
                {previewFeedback}
              </p>
            )}
          </div>
        )}

        {!loaded ? (
          <div className="lip-surface-card w-full rounded-2xl p-6 text-center text-sm text-slate-400">
            正在准备专注工作台...
          </div>
        ) : activeWrapUp !== null ? (
          <WrapUpModal
            key={activeWrapUp.id}
            session={activeWrapUp}
            onSave={handleSaveWrapUp}
            onSkip={handleSkipWrapUp}
            onClose={handleCloseWrapUp}
          />
        ) : (
          <IntentCard
            ref={intentCardRef}
            source="startup"
            standalone
            suggestions={suggestions}
            onStartFocus={handleStartFocus}
            onStartLeisure={handleStartLeisure}
            onDismiss={handleDismiss}
          />
        )}

        <p className="mt-5 text-center text-xs text-slate-500">
          {isPreview
            ? '预览沙盒演示中 · 点击任一操作后将关闭当前预览标签页'
            : activeWrapUp !== null
              ? '请先保存或跳过上次专注收尾 · 完成后继续本次开机意图选择'
              : '表态或跳过后本页将自动关闭 · 不会劫持平时的新标签页'}
        </p>
      </div>
    </main>
  );
}
