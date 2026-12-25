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
} from '../../src/utils/time';

const DURATION_OPTIONS: ReadonlyArray<{
  label: string;
  value: number | undefined;
}> = [
  { label: '不限时', value: undefined },
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '60 分钟', value: 60 },
];

export function App() {
  const [loaded, setLoaded] = useState(false);
  const [runtimeState, setRuntimeState] = useState<RuntimeState>(
    DEFAULT_RUNTIME_STATE,
  );
  const [settings, setSettings] = useState<UserSettings>(DEFAULT_USER_SETTINGS);
  const [sessionLogs, setSessionLogs] = useState<SessionLog[]>([]);
  const [now, setNow] = useState(() => Date.now());

  // 视图切换：主控面板 vs 最近记录 vs Popup 内嵌收尾
  const [showHistory, setShowHistory] = useState(false);
  const [wrapUpSession, setWrapUpSession] = useState<SessionState | null>(null);

  // 最近记录交互状态
  const [copiedLogId, setCopiedLogId] = useState<string | null>(null);
  const [expandedLogIds, setExpandedLogIds] = useState<Record<string, boolean>>(
    {},
  );
  const copyFeedbackTimerRef = useRef<number | null>(null);

  // idle 表单状态
  const [intentInput, setIntentInput] = useState('');
  const [durationMin, setDurationMin] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const idleInputRef = useRef<HTMLInputElement>(null);

  // focusing 行内切换意图状态
  const [editingIntent, setEditingIntent] = useState(false);
  const [draftIntent, setDraftIntent] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);

  const refreshState = async () => {
    const [stateRes, logsRes] = await Promise.all([
      sendBackgroundMessage({ type: 'GET_STATE' }),
      sendBackgroundMessage({ type: 'GET_SESSION_LOGS' }),
    ]);
    if (stateRes.ok) {
      setRuntimeState(stateRes.data.runtimeState);
      setSettings(stateRes.data.settings);
    }
    if (logsRes.ok) {
      setSessionLogs(logsRes.data.logs);
    }
    setLoaded(true);
  };

  useEffect(() => {
    void refreshState();

    const unsubRuntime = onRuntimeStateChanged((next) => {
      setRuntimeState(next);
      setNow(Date.now());
    });
    const unsubSettings = onUserSettingsChanged((next) => {
      setSettings(next);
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

  const handleStartFocus = async () => {
    const trimmed = intentInput.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({
      type: 'START_FOCUS',
      payload: {
        intent: trimmed,
        ...(durationMin !== undefined ? { durationMin } : {}),
      },
    });
    setBusy(false);

    if (res.ok) {
      setRuntimeState(res.data.runtimeState);
      setIntentInput('');
      setEditingIntent(false);
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleStartLeisure = async (minutes: number) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({
      type: 'START_LEISURE',
      payload: { durationMin: minutes },
    });
    setBusy(false);

    if (res.ok) {
      setRuntimeState(res.data.runtimeState);
    } else {
      setErrorMsg(res.error);
    }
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
      setRuntimeState(res.data.runtimeState);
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
      setRuntimeState(res.data.runtimeState);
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
    const res = await sendBackgroundMessage({
      type: 'COMPLETE_FOCUS',
      payload: {
        takeaway,
        refs,
        sessionSnapshot,
      },
    });
    if (!res.ok) {
      throw new Error(res.error);
    }
    setRuntimeState(res.data.runtimeState);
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
    const res = await sendBackgroundMessage({
      type: 'COMPLETE_FOCUS',
      payload: {
        skipWrapUp: true,
        sessionSnapshot,
      },
    });
    setWrapUpSession(null);
    if (res.ok) {
      setRuntimeState(res.data.runtimeState);
      setEditingIntent(false);
    } else {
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
      setRuntimeState(res.data.runtimeState);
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
      setRuntimeState(res.data.runtimeState);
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

  const modeDotClass =
    runtimeState.mode === 'focusing'
      ? 'bg-emerald-400'
      : runtimeState.mode === 'leisure'
        ? 'bg-slate-400'
        : 'bg-slate-600';

  const modeLabel =
    runtimeState.mode === 'focusing'
      ? '专注中'
      : runtimeState.mode === 'leisure'
        ? '纯休闲'
        : '空闲';

  return (
    <main className="w-[360px] bg-slate-950 p-4 text-slate-100 select-none">
      {/* 顶部栏 */}
      <header className="flex items-center justify-between border-b border-slate-800/80 pb-3">
        <div className="flex items-center gap-2">
          <span
            className={`inline-block h-2.5 w-2.5 rounded-full ${modeDotClass}`}
          />
          <span className="text-base font-semibold tracking-tight text-slate-50">
            lock-in-pls
          </span>
          <span className="text-sm text-slate-400">· {modeLabel}</span>
        </div>
        <div className="flex items-center gap-1">
          {wrapUpSession === null && (
            <button
              type="button"
              onClick={() => setShowHistory((prev) => !prev)}
              className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors duration-150 ${
                showHistory
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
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
            className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
          >
            设置
          </button>
        </div>
      </header>

      {errorMsg && (
        <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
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
          onClose={() => setWrapUpSession(null)}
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
              className="cursor-pointer rounded-md px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
            >
              ← 返回
            </button>
          </div>

          {sessionLogs.length === 0 ? (
            <div className="rounded-xl border border-slate-800/90 bg-slate-900/50 px-4 py-8 text-center">
              <p className="text-sm font-medium text-slate-300">
                暂无历史收尾记录
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
                完成专注任务并保存小结后，历史笔记会显示在这里，随时可一键复制 Markdown 或下载 .md 文件。
              </p>
            </div>
          ) : (
            <ul className="max-h-[420px] space-y-2.5 overflow-y-auto pr-0.5">
              {sessionLogs.map((log) => {
                const isCopied = copiedLogId === log.id;
                const isExpanded = Boolean(expandedLogIds[log.id]);
                const trimmedTakeaway = log.takeaway.trim();

                return (
                  <li
                    key={log.id}
                    className="rounded-xl border border-slate-800/90 bg-slate-900/55 p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                      <span className="tabular-nums">
                        {formatLocalDateTime(log.endedAt)}
                      </span>
                      <span className="rounded-full border border-slate-800 bg-slate-900 px-2 py-0.5 text-xs text-emerald-300 tabular-nums">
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
                        未填写文字结论
                      </p>
                    )}

                    {/* 操作按钮栏 */}
                    <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-slate-800/80 pt-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleCopyLogMarkdown(log)}
                          className={`cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors duration-150 ${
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
                          className="cursor-pointer rounded-md border border-slate-800 bg-slate-900 px-2 py-1 text-xs text-slate-300 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-100"
                        >
                          下载 .md
                        </button>
                      </div>

                      {log.refs.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => toggleExpandLogRefs(log.id)}
                          className="cursor-pointer rounded-md px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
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
                      <ul className="mt-2 space-y-1 rounded-lg border border-slate-800/80 bg-slate-950/70 p-2">
                        {log.refs.map((ref, idx) => (
                          <li key={`${ref.url}-${idx}`}>
                            <a
                              href={ref.url}
                              target="_blank"
                              rel="noreferrer"
                              title={ref.url}
                              className="block rounded px-1.5 py-1 transition-colors duration-150 hover:bg-slate-900"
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
        <section className="mt-4 space-y-4">
          <div>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm text-slate-400">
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
                  placeholder="输入新专注意图..."
                  className="w-full appearance-none rounded-lg border border-emerald-500/70 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingIntent(false)}
                    className="cursor-pointer rounded-md px-3 py-1.5 text-sm text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSwitchIntent()}
                    disabled={!draftIntent.trim() || busy}
                    className="cursor-pointer rounded-md bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    确认切换
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-3 rounded-xl border border-slate-800/90 bg-slate-900/60 px-3.5 py-3">
                <p className="text-sm text-slate-400">当前意图</p>
                <p className="mt-1 text-base font-medium break-words text-slate-50 select-text">
                  {runtimeState.session.intent}
                </p>
              </div>
            )}
          </div>

          {/* 放行与拉回统计 */}
          <div className="grid grid-cols-2 divide-x divide-slate-800 rounded-xl border border-slate-800/90 bg-slate-900/40 py-2.5">
            <div className="px-3.5">
              <p className="text-sm text-slate-400">本次放行</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-100 tabular-nums">
                {countAllowedPages(runtimeState.session)}
              </p>
            </div>
            <div className="px-3.5">
              <p className="text-sm text-slate-400">拉回次数</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-100 tabular-nums">
                {runtimeState.session.nudgeCount}
              </p>
            </div>
          </div>

          {/* 操作按钮 */}
          <div className="space-y-2 pt-1">
            <button
              type="button"
              onClick={() => void handleCompleteFocus()}
              disabled={busy}
              className="w-full cursor-pointer rounded-lg bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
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
                className="cursor-pointer rounded-lg border border-slate-800 bg-slate-900 py-2 text-sm font-medium text-slate-200 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 disabled:opacity-60"
              >
                切换意图
              </button>
              <button
                type="button"
                onClick={() => void handleCancelFocus()}
                disabled={busy}
                className="cursor-pointer rounded-lg border border-slate-800 bg-slate-900 py-2 text-sm font-medium text-slate-400 transition-colors duration-150 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300 disabled:opacity-60"
              >
                结束专注
              </button>
            </div>
          </div>
        </section>
      ) : runtimeState.mode === 'leisure' ? (
        /* ======================== LEISURE 态 ======================== */
        <section className="mt-4 space-y-4">
          <div className="rounded-xl border border-slate-800/90 bg-slate-900/50 px-4 py-5 text-center">
            <p className="text-sm text-slate-400">剩余纯休闲时间</p>
            <p className="mt-1.5 text-3xl font-semibold tracking-tight text-slate-100 tabular-nums">
              {formatRemainingMs((runtimeState.leisureEndAt ?? now) - now)}
            </p>
            <p className="mt-2 text-sm text-slate-400">
              休闲期间访问高危站点不会弹窗或触发检测。
            </p>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void handleEndLeisure(false)}
              disabled={busy}
              className="w-full cursor-pointer rounded-lg bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
            >
              提前结束休闲
            </button>
            <button
              type="button"
              onClick={() => void handleEndLeisure(true)}
              disabled={busy}
              className="w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-900 py-2 text-sm font-medium text-slate-300 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 disabled:opacity-60"
            >
              返回空闲
            </button>
          </div>
        </section>
      ) : (
        /* ======================== IDLE 态 ======================== */
        <section className="mt-4 space-y-4">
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
              onChange={(e) => setIntentInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleStartFocus();
                }
              }}
              placeholder="例如：查电路仿真报错 / 看 React 文档"
              className="mt-1.5 w-full appearance-none rounded-lg border border-slate-800 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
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
                      idleInputRef.current?.focus();
                    }}
                    className={`cursor-pointer rounded-md border px-2.5 py-1 text-sm transition-colors duration-150 ${
                      selected
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                        : 'border-slate-800 bg-slate-900/80 text-slate-300 hover:border-slate-700 hover:text-slate-100'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          )}

          {/* 倒计时分段切换 */}
          <div>
            <span className="block text-sm text-slate-400">专注时长</span>
            <div
              role="radiogroup"
              aria-label="专注时长"
              className="mt-1.5 grid grid-cols-4 rounded-lg border border-slate-800 bg-slate-900 p-0.5"
            >
              {DURATION_OPTIONS.map((opt) => {
                const active = durationMin === opt.value;
                return (
                  <button
                    key={opt.label}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => setDurationMin(opt.value)}
                    className={`cursor-pointer rounded-md py-1.5 text-sm font-medium transition-colors duration-150 ${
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
          </div>

          {/* 主按钮 */}
          <button
            type="button"
            onClick={() => void handleStartFocus()}
            disabled={!intentInput.trim() || busy}
            className="w-full cursor-pointer rounded-lg bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? '开启中...' : '开始专注'}
          </button>

          {/* 底部纯休闲快捷入口 & 最近记录快捷入口 */}
          <footer className="flex items-center justify-between border-t border-slate-800/80 pt-3">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void handleStartLeisure(15)}
                disabled={busy}
                className="cursor-pointer rounded-md px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
              >
                纯休闲 15 分钟
              </button>
              <button
                type="button"
                onClick={() => void handleStartLeisure(30)}
                disabled={busy}
                className="cursor-pointer rounded-md px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
              >
                纯休闲 30 分钟
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowHistory(true)}
              className="cursor-pointer rounded-md px-2 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-emerald-300"
            >
              最近记录
            </button>
          </footer>
        </section>
      )}
    </main>
  );
}
