import { useEffect, useMemo, useRef, useState } from 'react';
import {
  WrapUpModal,
  type WrapUpSaveInput,
} from '../../src/components/WrapUpModal';
import {
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
} from '../../src/constants/defaults';
import {
  buildMarkdownFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatLocalDateTime,
  formatSessionLogMarkdown,
} from '../../src/core/markdown';
import { sendBackgroundMessage } from '../../src/core/messaging';
import {
  onRuntimeStateChanged,
  onSessionLogsChanged,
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
  countAllowedPages,
  formatElapsedMs,
  formatRemainingMs,
  mergeIntentSuggestions,
  parseBoundedMinutes,
} from '../../src/utils/time';

const API_GUIDE_DISMISSED_KEY = 'lock-in-pls:api-guide-dismissed';

type FocusDurationChoice = 'unlimited' | 15 | 30 | 60 | 'custom';

const DURATION_OPTIONS: ReadonlyArray<{
  label: string;
  choice: FocusDurationChoice;
}> = [
  { label: '不限时', choice: 'unlimited' },
  { label: '15m', choice: 15 },
  { label: '30m', choice: 30 },
  { label: '60m', choice: 60 },
  { label: '自定义', choice: 'custom' },
];

const MIN_CUSTOM_FOCUS_MIN = 1;
const MAX_CUSTOM_FOCUS_MIN = 480;
const MIN_CUSTOM_LEISURE_MIN = 1;
const MAX_CUSTOM_LEISURE_MIN = 720;

function readApiGuideDismissed(): boolean {
  try {
    return window.localStorage.getItem(API_GUIDE_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeApiGuideDismissed(dismissed: boolean): void {
  try {
    if (dismissed) {
      window.localStorage.setItem(API_GUIDE_DISMISSED_KEY, '1');
    } else {
      window.localStorage.removeItem(API_GUIDE_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

export function App() {
  const [loaded, setLoaded] = useState(false);
  const [runtimeState, setRuntimeState] = useState<RuntimeState>(
    DEFAULT_RUNTIME_STATE,
  );
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_USER_SETTINGS);
  const [sessionLogs, setSessionLogs] = useState<SessionLog[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [apiGuideDismissed, setApiGuideDismissed] = useState(
    readApiGuideDismissed,
  );

  // 视图切换：主控面板 vs 最近记录 vs Popup 内嵌收尾
  const [showHistory, setShowHistory] = useState(false);
  const [wrapUpSession, setWrapUpSession] = useState<SessionState | null>(null);
  const localSavedWrapUpIdRef = useRef<string | null>(null);
  const runtimeStateRef = useRef<RuntimeState>(DEFAULT_RUNTIME_STATE);
  const settingsRef = useRef<UserSettings>(DEFAULT_USER_SETTINGS);

  // 最近记录交互状态
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>(
    {},
  );
  const copyFeedbackTimerRef = useRef<number | null>(null);

  // idle 专注表单状态
  const [intentInput, setIntentInput] = useState('');
  const [durationChoice, setDurationChoice] =
    useState<FocusDurationChoice>('unlimited');
  const [customFocusMinInput, setCustomFocusMinInput] = useState('25');

  // idle 纯休闲自定义状态
  const [showCustomLeisure, setShowCustomLeisure] = useState(false);
  const [customLeisureMinInput, setCustomLeisureMinInput] = useState('45');

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const idleInputRef = useRef<HTMLInputElement>(null);
  const customFocusInputRef = useRef<HTMLInputElement>(null);
  const customLeisureInputRef = useRef<HTMLInputElement>(null);

  // focusing 行内切换意图状态
  const [editingIntent, setEditingIntent] = useState(false);
  const [draftIntent, setDraftIntent] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);

  const parsedCustomFocusMin = useMemo(
    () =>
      parseBoundedMinutes(
        customFocusMinInput,
        MIN_CUSTOM_FOCUS_MIN,
        MAX_CUSTOM_FOCUS_MIN,
      ),
    [customFocusMinInput],
  );

  const parsedCustomLeisureMin = useMemo(
    () =>
      parseBoundedMinutes(
        customLeisureMinInput,
        MIN_CUSTOM_LEISURE_MIN,
        MAX_CUSTOM_LEISURE_MIN,
      ),
    [customLeisureMinInput],
  );

  const applyRuntimeState = (next: RuntimeState) => {
    runtimeStateRef.current = next;
    setRuntimeState(next);
  };

  const refreshState = async () => {
    const [stateRes, logsRes] = await Promise.all([
      sendBackgroundMessage({ type: 'GET_STATE' }),
      sendBackgroundMessage({ type: 'GET_SESSION_LOGS' }),
    ]);
    if (stateRes.ok) {
      const nextRuntime = stateRes.data.runtimeState;
      const nextSettings = stateRes.data.settings;
      applyRuntimeState(nextRuntime);
      settingsRef.current = nextSettings;
      setSettings(nextSettings);
      if (nextSettings.api.apiKey.trim()) {
        writeApiGuideDismissed(false);
        setApiGuideDismissed(false);
      }
      if (
        nextRuntime.mode === 'idle' &&
        nextRuntime.pendingWrapUpSession &&
        nextSettings.preferences.enableWrapUp
      ) {
        const pending = nextRuntime.pendingWrapUpSession;
        setShowHistory(false);
        setWrapUpSession((prev) => {
          if (prev && localSavedWrapUpIdRef.current === prev.id) {
            return prev;
          }
          return prev?.id === pending.id ? prev : pending;
        });
      }
    }
    if (logsRes.ok) {
      setSessionLogs(logsRes.data.logs);
    }
    setLoaded(true);
  };

  useEffect(() => {
    void refreshState();

    const unsubRuntime = onRuntimeStateChanged((next) => {
      applyRuntimeState(next);
      setNow(Date.now());
      if (
        next.mode === 'idle' &&
        next.pendingWrapUpSession &&
        settingsRef.current.preferences.enableWrapUp
      ) {
        const pending = next.pendingWrapUpSession;
        setShowHistory(false);
        setWrapUpSession((prev) => {
          if (prev && localSavedWrapUpIdRef.current === prev.id) {
            return prev;
          }
          return prev?.id === pending.id ? prev : pending;
        });
      } else {
        setWrapUpSession((prev) => {
          if (!prev) return null;
          if (localSavedWrapUpIdRef.current === prev.id) return prev;
          if (next.mode === 'focusing' && next.session?.id === prev.id) {
            return prev;
          }
          return null;
        });
      }
    });
    const unsubSettings = onUserSettingsChanged((next) => {
      settingsRef.current = next;
      setSettings(next);
      if (next.api.apiKey.trim()) {
        writeApiGuideDismissed(false);
        setApiGuideDismissed(false);
      }
    });
    const unsubLogs = onSessionLogsChanged((next) => {
      setSessionLogs(next);
    });

    return () => {
      unsubRuntime();
      unsubSettings();
      unsubLogs();
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  // 专注态 / 休闲态每秒更新计时器，并在到点时触发后台状态归位检查
  useEffect(() => {
    if (runtimeState.mode === 'idle') {
      return;
    }

    setNow(Date.now());
    const timer = window.setInterval(() => {
      const currentNow = Date.now();
      setNow(currentNow);

      const focusExpired =
        runtimeState.mode === 'focusing' &&
        runtimeState.session?.endAt !== undefined &&
        runtimeState.session.endAt <= currentNow;
      const leisureExpired =
        runtimeState.mode === 'leisure' &&
        runtimeState.leisureEndAt !== undefined &&
        runtimeState.leisureEndAt <= currentNow;

      if (focusExpired || leisureExpired) {
        void refreshState();
      }
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    runtimeState.mode,
    runtimeState.leisureEndAt,
    runtimeState.session?.endAt,
  ]);

  useEffect(() => {
    if (
      loaded &&
      runtimeState.mode === 'idle' &&
      !showHistory &&
      wrapUpSession === null
    ) {
      idleInputRef.current?.focus();
    }
  }, [loaded, runtimeState.mode, showHistory, wrapUpSession]);

  useEffect(() => {
    if (
      runtimeState.mode === 'idle' &&
      !showHistory &&
      wrapUpSession === null &&
      durationChoice === 'custom'
    ) {
      const timer = window.setTimeout(() => {
        customFocusInputRef.current?.focus();
        customFocusInputRef.current?.select();
      }, 10);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [durationChoice, runtimeState.mode, showHistory, wrapUpSession]);

  useEffect(() => {
    if (
      runtimeState.mode === 'idle' &&
      !showHistory &&
      wrapUpSession === null &&
      showCustomLeisure
    ) {
      const timer = window.setTimeout(() => {
        customLeisureInputRef.current?.focus();
        customLeisureInputRef.current?.select();
      }, 10);
      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [showCustomLeisure, runtimeState.mode, showHistory, wrapUpSession]);

  useEffect(() => {
    if (editingIntent) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingIntent]);

  const intentSuggestions = useMemo(
    () =>
      mergeIntentSuggestions(
        settings.recentIntents,
        settings.presetIntents,
      ).slice(0, 8),
    [settings.recentIntents, settings.presetIntents],
  );

  const openOptions = () => {
    if (chrome.runtime?.openOptionsPage) {
      void chrome.runtime.openOptionsPage();
    }
  };

  const handleDismissApiGuide = () => {
    writeApiGuideDismissed(true);
    setApiGuideDismissed(true);
  };

  const resolveDurationMin = (): number | undefined | null => {
    if (durationChoice === 'unlimited') {
      return undefined;
    }
    if (durationChoice === 'custom') {
      return parsedCustomFocusMin;
    }
    return durationChoice;
  };

  const handleStartFocus = async () => {
    const trimmed = intentInput.trim();
    if (!trimmed || busy) return;

    const resolvedDuration = resolveDurationMin();
    if (resolvedDuration === null) {
      setErrorMsg(
        `请输入 ${MIN_CUSTOM_FOCUS_MIN}–${MAX_CUSTOM_FOCUS_MIN} 之间的专注分钟数`,
      );
      customFocusInputRef.current?.focus();
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({
      type: 'START_FOCUS',
      payload: {
        intent: trimmed,
        ...(resolvedDuration !== undefined
          ? { durationMin: resolvedDuration }
          : {}),
        originSource: 'popup',
      },
    });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      setIntentInput('');
      setEditingIntent(false);
      setShowCustomLeisure(false);
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleStartLeisure = async (options: {
    durationMin?: number;
    untilEndOfDay?: boolean;
  }) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({
      type: 'START_LEISURE',
      payload: options,
    });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      setShowCustomLeisure(false);
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleConfirmCustomLeisure = async () => {
    if (busy) return;
    if (parsedCustomLeisureMin === null) {
      setErrorMsg(
        `请输入 ${MIN_CUSTOM_LEISURE_MIN}–${MAX_CUSTOM_LEISURE_MIN} 之间的休闲分钟数`,
      );
      customLeisureInputRef.current?.focus();
      return;
    }
    await handleStartLeisure({ durationMin: parsedCustomLeisureMin });
  };

  const handleSwitchIntent = async () => {
    const trimmed = draftIntent.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({
      type: 'SWITCH_INTENT',
      payload: { intent: trimmed },
    });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      setEditingIntent(false);
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleCompleteFocus = async () => {
    if (busy) return;
    setErrorMsg(null);

    if (settings.preferences.enableWrapUp && runtimeState.session) {
      setEditingIntent(false);
      setShowHistory(false);
      setWrapUpSession(runtimeState.session);
      return;
    }

    setBusy(true);
    const res = await sendBackgroundMessage({
      type: 'COMPLETE_FOCUS',
      payload: { skipWrapUp: true },
    });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      setEditingIntent(false);
    } else {
      setErrorMsg(res.error);
    }
  };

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
    applyRuntimeState(res.data.runtimeState);
    setEditingIntent(false);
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
    if (res.ok) {
      const nextRuntime = res.data.runtimeState;
      applyRuntimeState(nextRuntime);
      setEditingIntent(false);
      const nextPending =
        nextRuntime.mode === 'idle' &&
        settingsRef.current.preferences.enableWrapUp &&
        nextRuntime.pendingWrapUpSession &&
        nextRuntime.pendingWrapUpSession.id !== sessionSnapshot.id
          ? nextRuntime.pendingWrapUpSession
          : null;
      setWrapUpSession(nextPending);
    } else {
      setWrapUpSession(null);
      setErrorMsg(res.error);
    }
  };

  const handleCancelFocus = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({ type: 'CANCEL_FOCUS' });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      setEditingIntent(false);
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleEndLeisure = async (closeAfter = false) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({ type: 'END_LEISURE' });
    setBusy(false);

    if (res.ok) {
      applyRuntimeState(res.data.runtimeState);
      if (closeAfter && typeof window.close === 'function') {
        window.close();
      }
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleCopyLogMarkdown = async (log: SessionLog) => {
    setErrorMsg(null);
    const markdown = formatSessionLogMarkdown(log);
    const ok = await copyMarkdownToClipboard(markdown);
    if (!ok) {
      setErrorMsg('复制失败，请重试或直接下载 .md 文件');
      return;
    }
    setCopiedLogId(log.id);
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      setCopiedLogId((prev) => (prev === log.id ? null : prev));
    }, 2000);
  };

  const handleDownloadLogMarkdown = (log: SessionLog) => {
    const markdown = formatSessionLogMarkdown(log);
    const filename = buildMarkdownFilename(log);
    downloadMarkdownFile(markdown, filename);
  };

  const toggleExpandLogRefs = (logId: string) => {
    setExpandedLogIds((prev) => ({
      ...prev,
      [logId]: !prev[logId],
    }));
  };

  const modeBadgeClass =
    runtimeState.mode === 'focusing'
      ? 'border-emerald-500/30 bg-emerald-500/12 text-emerald-300'
      : runtimeState.mode === 'leisure'
        ? 'border-white/10 bg-slate-800/85 text-slate-300'
        : 'border-white/10 bg-slate-950/70 text-slate-400';

  const modeDotClass =
    runtimeState.mode === 'focusing'
      ? 'bg-emerald-400'
      : runtimeState.mode === 'leisure'
        ? 'bg-slate-400'
        : 'bg-slate-500';

  const modeLabel =
    runtimeState.mode === 'focusing'
      ? '专注中'
      : runtimeState.mode === 'leisure'
        ? '纯休闲'
        : '空闲';

  const showApiKeyGuide =
    loaded &&
    !settings.api.apiKey.trim() &&
    !apiGuideDismissed &&
    wrapUpSession === null;

  const isStartFocusDisabled =
    !intentInput.trim() ||
    busy ||
    (durationChoice === 'custom' && parsedCustomFocusMin === null);

  return (
    <div className="w-[368px] bg-slate-950 p-1.5 text-slate-100 select-none">
      <main className="rounded-2xl border border-white/10 bg-slate-900/65 p-3.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]">
        {/* 顶部栏 */}
        <header className="flex items-center justify-between border-b border-white/10 pb-3">
          <div className="flex items-center gap-2">
            <img
              src="/icon/32.png"
              alt=""
              width={20}
              height={20}
              className="h-5 w-5 shrink-0 rounded-[5px]"
            />
            <span className="text-sm font-semibold tracking-tight text-slate-50">
              lock-in-pls
            </span>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${modeBadgeClass}`}
            >
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${modeDotClass}`}
              />
              {modeLabel}
            </span>
          </div>

          <div className="flex items-center gap-1">
            {wrapUpSession === null && (
              <button
                type="button"
                onClick={() => setShowHistory((prev) => !prev)}
                className={`cursor-pointer rounded-xl px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                  showHistory
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : 'text-slate-400 hover:bg-slate-800/80 hover:text-slate-200'
                }`}
              >
                {showHistory
                  ? '返回面板'
                  : `最近记录${sessionLogs.length > 0 ? ` (${sessionLogs.length})` : ''}`}
              </button>
            )}
            <button
              type="button"
              onClick={openOptions}
              className="cursor-pointer rounded-xl px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200"
            >
              设置
            </button>
          </div>
        </header>

        {/* 未配置 API Key 柔和一次性引导条 */}
        {showApiKeyGuide && (
          <div className="mt-3 flex items-center justify-between gap-1.5 rounded-xl border border-amber-400/25 bg-amber-500/10 py-2 pr-1.5 pl-3">
            <button
              type="button"
              onClick={() => {
                handleDismissApiGuide();
                openOptions();
              }}
              className="flex-1 cursor-pointer text-left text-xs leading-snug text-amber-200/95 transition-colors duration-150 hover:text-amber-100"
            >
              尚未配置 AI 接口，目前仅放行不检测 ·{' '}
              <span className="font-semibold text-amber-300 underline decoration-amber-400/50 underline-offset-2">
                去配置 →
              </span>
            </button>
            <button
              type="button"
              onClick={handleDismissApiGuide}
              aria-label="关闭提示"
              title="不再提示"
              className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-amber-300/70 transition-colors duration-150 hover:bg-amber-500/15 hover:text-amber-200"
            >
              <svg
                viewBox="0 0 16 16"
                fill="none"
                className="h-3.5 w-3.5"
                aria-hidden="true"
              >
                <path
                  d="M4.5 4.5l7 7M11.5 4.5l-7 7"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        )}

        {errorMsg && (
          <p className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMsg}
          </p>
        )}

        {!loaded ? (
          <div className="py-10 text-center text-sm text-slate-400">
            正在同步状态...
          </div>
        ) : wrapUpSession !== null ? (
          /* ======================== POPUP 内嵌收尾填写 + 导出视图 ======================== */
          <WrapUpModal
            key={wrapUpSession.id}
            variant="embedded"
            session={wrapUpSession}
            onSave={handleSaveWrapUp}
            onSkip={handleSkipWrapUp}
            onClose={() => {
              const closedId = wrapUpSession.id;
              localSavedWrapUpIdRef.current = null;
              const latestRuntime = runtimeStateRef.current;
              const nextPending =
                latestRuntime.mode === 'idle' &&
                settingsRef.current.preferences.enableWrapUp &&
                latestRuntime.pendingWrapUpSession &&
                latestRuntime.pendingWrapUpSession.id !== closedId
                  ? latestRuntime.pendingWrapUpSession
                  : null;
              setWrapUpSession(nextPending);
            }}
          />
        ) : showHistory ? (
          /* ======================== 最近记录历史面板 ======================== */
          <section className="mt-3.5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  最近收尾记录
                </h2>
                <p className="text-xs text-slate-500">
                  本地保留最近 {sessionLogs.length} / 100 条，可直接导入 Obsidian
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowHistory(false)}
                className="cursor-pointer rounded-xl px-2.5 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200"
              >
                ← 返回
              </button>
            </div>

            {sessionLogs.length === 0 ? (
              <div className="rounded-2xl border border-white/10 bg-slate-950/55 px-4 py-8 text-center">
                <p className="text-sm font-medium text-slate-300">
                  还没有收尾笔记
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                  完成一次专注并保存小结后，历史记录会保存在这里，随时可复制 Markdown 或下载 .md 文件。
                </p>
              </div>
            ) : (
              <ul className="max-h-[412px] space-y-2.5 overflow-y-auto pr-0.5">
                {sessionLogs.map((log) => {
                  const isCopied = copiedLogId === log.id;
                  const isExpanded = Boolean(expandedLogIds[log.id]);
                  const trimmedTakeaway = log.takeaway.trim();

                  return (
                    <li
                      key={log.id}
                      className="rounded-2xl border border-white/10 bg-slate-950/55 p-3"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                        <span className="tabular-nums">
                          {formatLocalDateTime(log.endedAt)}
                        </span>
                        <span className="rounded-full border border-white/10 bg-slate-900 px-2 py-0.5 text-xs text-emerald-300 tabular-nums">
                          {log.durationMin} 分钟
                        </span>
                      </div>

                      <p className="mt-1.5 text-sm leading-snug font-semibold break-words text-slate-100 select-text">
                        {log.intent}
                      </p>

                      {trimmedTakeaway ? (
                        <p className="mt-1 text-xs leading-relaxed break-words text-slate-300 select-text">
                          {trimmedTakeaway}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-slate-500 italic">
                          未填写文字小结
                        </p>
                      )}

                      {/* 操作按钮栏 */}
                      <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-white/10 pt-2">
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleCopyLogMarkdown(log)}
                            className={`cursor-pointer rounded-xl px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                              isCopied
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                            }`}
                          >
                            {isCopied ? '已复制 ✓' : '复制 Markdown'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadLogMarkdown(log)}
                            className="cursor-pointer rounded-xl border border-white/10 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-100"
                          >
                            下载 .md
                          </button>
                        </div>

                        {log.refs.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => toggleExpandLogRefs(log.id)}
                            className="cursor-pointer rounded-xl px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                          >
                            {isExpanded
                              ? '收起链接'
                              : `链接 (${log.refs.length})`}
                          </button>
                        ) : (
                          <span className="px-1.5 text-xs text-slate-600">
                            0 条链接
                          </span>
                        )}
                      </div>

                      {/* 展开参考链接列表 */}
                      {isExpanded && log.refs.length > 0 && (
                        <ul className="mt-2 space-y-1 rounded-xl border border-white/10 bg-slate-950/80 p-2">
                          {log.refs.map((ref, idx) => (
                            <li key={`${ref.url}-${idx}`}>
                              <a
                                href={ref.url}
                                target="_blank"
                                rel="noreferrer"
                                title={ref.url}
                                className="block rounded-lg px-1.5 py-1 transition-colors duration-150 hover:bg-slate-900"
                              >
                                <span className="block truncate text-xs font-medium text-emerald-300">
                                  {ref.title || ref.url}
                                </span>
                                <span className="block truncate text-xs text-slate-500">
                                  {ref.url}
                                </span>
                              </a>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        ) : runtimeState.mode === 'focusing' && runtimeState.session ? (
          /* ======================== FOCUSING 态 ======================== */
          <section className="mt-3.5 space-y-3.5">
            <div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs font-medium text-slate-400">
                  {runtimeState.session.endAt !== undefined
                    ? '剩余专注时间'
                    : '已专注时长'}
                </span>
                <span className="text-2xl font-semibold tracking-tight text-emerald-400 tabular-nums">
                  {runtimeState.session.endAt !== undefined
                    ? formatRemainingMs(runtimeState.session.endAt - now)
                    : formatElapsedMs(now - runtimeState.session.startedAt)}
                </span>
              </div>

              {editingIntent ? (
                <div className="mt-3 space-y-2">
                  <input
                    ref={editInputRef}
                    type="search"
                    name="lock-in-pls-intent-query"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    aria-autocomplete="none"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-bwignore="true"
                    data-form-type="other"
                    value={draftIntent}
                    onChange={(e) => setDraftIntent(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSwitchIntent();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingIntent(false);
                      }
                    }}
                    placeholder="输入接下来准备推进的正事..."
                    className="w-full appearance-none rounded-xl border border-emerald-500/70 bg-slate-950/80 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingIntent(false)}
                      className="cursor-pointer rounded-xl px-3 py-1.5 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSwitchIntent()}
                      disabled={!draftIntent.trim() || busy}
                      className="cursor-pointer rounded-xl bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      确认切换
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-3 rounded-2xl border border-white/10 bg-slate-950/60 px-3.5 py-3">
                  <p className="text-xs font-medium text-slate-400">当前意图</p>
                  <p className="mt-1 text-base leading-snug font-medium break-words text-slate-50 select-text">
                    {runtimeState.session.intent}
                  </p>
                </div>
              )}
            </div>

            {/* 放行与拉回统计 */}
            <div className="grid grid-cols-2 divide-x divide-white/10 rounded-2xl border border-white/10 bg-slate-950/50 py-2.5">
              <div className="px-3.5">
                <p className="text-xs text-slate-400">本次放行</p>
                <p className="mt-0.5 text-lg font-semibold text-slate-100 tabular-nums">
                  {countAllowedPages(runtimeState.session)}
                </p>
              </div>
              <div className="px-3.5">
                <p className="text-xs text-slate-400">拉回次数</p>
                <p className="mt-0.5 text-lg font-semibold text-slate-100 tabular-nums">
                  {runtimeState.session.nudgeCount}
                </p>
              </div>
            </div>

            {/* 操作按钮 */}
            <div className="space-y-2 pt-0.5">
              <button
                type="button"
                onClick={() => void handleCompleteFocus()}
                disabled={busy}
                className="w-full cursor-pointer rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                完成任务
              </button>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDraftIntent(runtimeState.session?.intent ?? '');
                    setEditingIntent(true);
                  }}
                  disabled={busy}
                  className="cursor-pointer rounded-xl border border-white/10 bg-slate-950/70 py-2 text-sm font-medium text-slate-200 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 disabled:opacity-60"
                >
                  切换意图
                </button>
                <button
                  type="button"
                  onClick={() => void handleCancelFocus()}
                  disabled={busy}
                  className="cursor-pointer rounded-xl border border-white/10 bg-slate-950/70 py-2 text-sm font-medium text-slate-400 transition-colors duration-150 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-60"
                >
                  结束专注
                </button>
              </div>
            </div>
          </section>
        ) : runtimeState.mode === 'leisure' ? (
          /* ======================== LEISURE 态 ======================== */
          <section className="mt-3.5 space-y-3.5">
            <div className="rounded-2xl border border-white/10 bg-slate-950/60 px-4 py-5 text-center">
              {runtimeState.leisureLabel === 'until_end_of_day' ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  今日结束前免打扰
                </span>
              ) : (
                <p className="text-xs font-medium text-slate-400">
                  剩余纯休闲时间
                </p>
              )}

              <p className="mt-2 text-3xl font-semibold tracking-tight text-slate-100 tabular-nums">
                {formatRemainingMs((runtimeState.leisureEndAt ?? now) - now)}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-slate-400">
                {runtimeState.leisureLabel === 'until_end_of_day'
                  ? '今天剩余时间访问任何站点均不弹窗、不检测，次日 00:00 自动恢复空闲。'
                  : '休息期间打开娱乐或社交站点不会打扰你，到点自动恢复空闲。'}
              </p>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => void handleEndLeisure(false)}
                disabled={busy}
                className="w-full cursor-pointer rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
              >
                结束休闲并开启专注
              </button>
              <button
                type="button"
                onClick={() => void handleEndLeisure(true)}
                disabled={busy}
                className="w-full cursor-pointer rounded-xl border border-white/10 bg-slate-950/70 py-2 text-sm font-medium text-slate-300 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 disabled:opacity-60"
              >
                返回空闲
              </button>
            </div>
          </section>
        ) : (
          /* ======================== IDLE 态 ======================== */
          <section className="mt-3.5 space-y-3.5">
            <div>
              <label
                htmlFor="popup-intent-input"
                className="block text-sm font-medium text-slate-200"
              >
                现在准备专心做什么？
              </label>
              <input
                id="popup-intent-input"
                ref={idleInputRef}
                type="search"
                name="lock-in-pls-intent-query"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-autocomplete="none"
                data-1p-ignore="true"
                data-lpignore="true"
                data-bwignore="true"
                data-form-type="other"
                autoFocus
                value={intentInput}
                onChange={(e) => {
                  setIntentInput(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleStartFocus();
                  }
                }}
                placeholder="例如：查电路仿真报错 / 看 React 文档"
                className="mt-1.5 w-full appearance-none rounded-xl border border-white/12 bg-slate-950/75 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {/* 高频意图快选标签 */}
            {intentSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {intentSuggestions.map((tag) => {
                  const selected = intentInput.trim() === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => {
                        setIntentInput(tag);
                        if (errorMsg) setErrorMsg(null);
                        idleInputRef.current?.focus();
                      }}
                      className={`cursor-pointer rounded-xl border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                        selected
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-white/10 bg-slate-950/60 text-slate-300 hover:border-white/20 hover:text-slate-100'
                      }`}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            )}

            {/* 倒计时分段切换（支持不限时 / 15m / 30m / 60m / 自定义） */}
            <div>
              <span className="block text-xs font-medium text-slate-400">
                专注时长
              </span>
              <div
                role="radiogroup"
                aria-label="专注时长"
                className="mt-1.5 grid grid-cols-5 rounded-xl border border-white/10 bg-slate-950/75 p-0.5"
              >
                {DURATION_OPTIONS.map((opt) => {
                  const active = durationChoice === opt.choice;
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => {
                        setDurationChoice(opt.choice);
                        if (errorMsg) setErrorMsg(null);
                      }}
                      className={`cursor-pointer rounded-lg py-1.5 text-xs font-medium transition-colors duration-150 ${
                        active
                          ? 'bg-slate-800 text-emerald-300'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {durationChoice === 'custom' && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/65 px-3 py-2">
                  <span className="text-xs text-slate-400">
                    自定义时长（{MIN_CUSTOM_FOCUS_MIN}–{MAX_CUSTOM_FOCUS_MIN}）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={customFocusInputRef}
                      type="search"
                      inputMode="numeric"
                      name="lock-in-pls-popup-custom-focus-min"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      aria-label="自定义专注分钟数"
                      data-1p-ignore="true"
                      data-lpignore="true"
                      data-bwignore="true"
                      data-form-type="other"
                      value={customFocusMinInput}
                      onChange={(e) => {
                        const digits = e.target.value
                          .replace(/[^\d]/g, '')
                          .slice(0, 3);
                        setCustomFocusMinInput(digits);
                        if (errorMsg) setErrorMsg(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (parsedCustomFocusMin === null) {
                            setErrorMsg(
                              `请输入 ${MIN_CUSTOM_FOCUS_MIN}–${MAX_CUSTOM_FOCUS_MIN} 之间的专注分钟数`,
                            );
                            return;
                          }
                          if (!intentInput.trim()) {
                            idleInputRef.current?.focus();
                            return;
                          }
                          void handleStartFocus();
                        }
                      }}
                      placeholder="25"
                      className={`w-16 appearance-none rounded-lg border bg-slate-900 px-2.5 py-1 text-right text-xs font-medium text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                        customFocusMinInput.trim() &&
                        parsedCustomFocusMin === null
                          ? 'border-rose-500/60 focus:border-rose-400'
                          : 'border-white/12 focus:border-emerald-500'
                      }`}
                    />
                    <span className="text-xs text-slate-400">分钟</span>
                  </div>
                </div>
              )}
            </div>

            {/* 主按钮 */}
            <button
              type="button"
              onClick={() => void handleStartFocus()}
              disabled={isStartFocusDisabled}
              className="w-full cursor-pointer rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? '正在开启...' : '开始专注'}
            </button>

            {/* 底部纯休闲快捷入口（15 分钟 / 30 分钟 / 今日结束前 / 自定义） */}
            <footer className="space-y-2 border-t border-white/10 pt-3">
              <div className="flex items-center justify-between gap-1.5">
                <span className="shrink-0 text-xs text-slate-400">纯休闲</span>
                <div className="flex flex-wrap items-center justify-end gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      void handleStartLeisure({ durationMin: 15 })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200 disabled:opacity-50"
                  >
                    15 分钟
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleStartLeisure({ durationMin: 30 })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200 disabled:opacity-50"
                  >
                    30 分钟
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleStartLeisure({ untilEndOfDay: true })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200 disabled:opacity-50"
                  >
                    今日结束前
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowCustomLeisure((prev) => !prev);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    disabled={busy}
                    className={`cursor-pointer rounded-lg px-2 py-1 text-xs font-medium transition-colors duration-150 disabled:opacity-50 ${
                      showCustomLeisure
                        ? 'bg-slate-800 text-emerald-300'
                        : 'text-slate-400 hover:bg-slate-800/80 hover:text-slate-200'
                    }`}
                  >
                    自定义
                  </button>
                </div>
              </div>

              {showCustomLeisure && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-950/65 px-3 py-2">
                  <span className="text-xs text-slate-400">
                    休闲（{MIN_CUSTOM_LEISURE_MIN}–{MAX_CUSTOM_LEISURE_MIN}）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={customLeisureInputRef}
                      type="search"
                      inputMode="numeric"
                      name="lock-in-pls-popup-custom-leisure-min"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      aria-label="自定义休闲分钟数"
                      data-1p-ignore="true"
                      data-lpignore="true"
                      data-bwignore="true"
                      data-form-type="other"
                      value={customLeisureMinInput}
                      onChange={(e) => {
                        const digits = e.target.value
                          .replace(/[^\d]/g, '')
                          .slice(0, 3);
                        setCustomLeisureMinInput(digits);
                        if (errorMsg) setErrorMsg(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleConfirmCustomLeisure();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setShowCustomLeisure(false);
                          idleInputRef.current?.focus();
                        }
                      }}
                      placeholder="45"
                      className={`w-16 appearance-none rounded-lg border bg-slate-900 px-2.5 py-1 text-right text-xs font-medium text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
                        customLeisureMinInput.trim() &&
                        parsedCustomLeisureMin === null
                          ? 'border-rose-500/60 focus:border-rose-400'
                          : 'border-white/12 focus:border-emerald-500'
                      }`}
                    />
                    <span className="text-xs text-slate-400">分钟</span>
                    <button
                      type="button"
                      onClick={() => void handleConfirmCustomLeisure()}
                      disabled={parsedCustomLeisureMin === null || busy}
                      className="ml-0.5 cursor-pointer rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 transition-colors duration-150 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      确定
                    </button>
                  </div>
                </div>
              )}
            </footer>
          </section>
        )}
      </main>
    </div>
  );
}
