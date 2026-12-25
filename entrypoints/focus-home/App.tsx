import { useEffect, useMemo, useRef, useState } from 'react';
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
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // focusing 态切换意图状态
  const [editingIntent, setEditingIntent] = useState(false);
  const [draftIntent, setDraftIntent] = useState('');
  const editInputRef = useRef<HTMLInputElement>(null);

  // idle 态快速开启专注表单状态
  const [idleIntentInput, setIdleIntentInput] = useState('');
  const [durationMin, setDurationMin] = useState<number | undefined>(undefined);
  const idleInputRef = useRef<HTMLInputElement>(null);

  // 收尾沉淀弹窗快照
  const [wrapUpSession, setWrapUpSession] = useState<SessionState | null>(null);

  const refreshState = async () => {
    const res = await sendBackgroundMessage({ type: 'GET_STATE' });
    if (res.ok) {
      setRuntimeState(res.data.runtimeState);
      setSettings(res.data.settings);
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

    return () => {
      unsubRuntime();
      unsubSettings();
    };
  }, []);

  // 专注态 / 休闲态每秒更新计时器，并在到点时触发后台状态归位同步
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

      if (focusExpired && settings.preferences.enableWrapUp && runtimeState.session) {
        const expiring = runtimeState.session;
        setWrapUpSession((prev) => prev ?? expiring);
      }

      if (focusExpired || leisureExpired) {
        void refreshState();
      }
    }, 1_000);

    return () => {
      window.clearInterval(timer);
    };
  }, [
    runtimeState.mode,
    runtimeState.leisureEndAt,
    runtimeState.session,
    settings.preferences.enableWrapUp,
  ]);

  useEffect(() => {
    if (editingIntent) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingIntent]);

  useEffect(() => {
    if (loaded && runtimeState.mode === 'idle') {
      idleInputRef.current?.focus();
    }
  }, [loaded, runtimeState.mode]);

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

  const handleStartFocus = async () => {
    const trimmed = idleIntentInput.trim();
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
      setIdleIntentInput('');
    } else {
      setErrorMsg(res.error);
    }
  };

  const handleEndLeisure = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    const res = await sendBackgroundMessage({ type: 'END_LEISURE' });
    setBusy(false);

    if (res.ok) {
      setRuntimeState(res.data.runtimeState);
    } else {
      setErrorMsg(res.error);
    }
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
        ? '纯休闲放行'
        : '当前空闲';

  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-slate-950 px-6 py-12 text-slate-100 select-none">
      <div className="w-full max-w-lg">
        {/* 顶部轻量品牌状态头 */}
        <header className="mb-4 flex items-center justify-between px-1">
          <div className="flex items-center gap-2">
            <span className={`inline-block h-2.5 w-2.5 rounded-full ${modeDotClass}`} />
            <span className="text-sm font-semibold tracking-tight text-slate-200">
              lock-in-pls
            </span>
            <span className="text-xs text-slate-500">· 专注中转页 · {modeLabel}</span>
          </div>
          <button
            type="button"
            onClick={openOptions}
            className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
          >
            扩展设置
          </button>
        </header>

        {errorMsg && (
          <p className="mb-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm text-rose-300">
            {errorMsg}
          </p>
        )}

        {!loaded ? (
          <section className="rounded-3xl border border-slate-800/90 bg-slate-900/50 p-10 text-center">
            <p className="text-sm text-slate-400">正在同步专注状态...</p>
          </section>
        ) : runtimeState.mode === 'focusing' && runtimeState.session ? (
          /* ======================== FOCUSING 态 ======================== */
          <section className="rounded-3xl border border-slate-800/90 bg-slate-900/55 p-8 shadow-2xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-300">
                <span className="inline-block h-2 w-2 rounded-full bg-emerald-400" />
                已从偏离页面回到专注中转站
              </span>
              {runtimeState.session.endAt !== undefined && (
                <span className="text-xs text-slate-400 tabular-nums">
                  已专注 {formatElapsedMs(now - runtimeState.session.startedAt)}
                </span>
              )}
            </div>

            {/* 实时跳动主计时器 */}
            <div className="mt-6 flex items-baseline justify-between gap-4 border-b border-slate-800/80 pb-6">
              <div>
                <p className="text-xs font-medium text-slate-400">
                  {runtimeState.session.endAt !== undefined
                    ? '剩余专注倒计时'
                    : '本次已专注时长'}
                </p>
                <p className="mt-1.5 text-4xl font-semibold tracking-tight text-emerald-400 tabular-nums">
                  {runtimeState.session.endAt !== undefined
                    ? formatRemainingMs(runtimeState.session.endAt - now)
                    : formatElapsedMs(now - runtimeState.session.startedAt)}
                </p>
              </div>

              {/* 放行与拉回统计 */}
              <div className="flex items-center gap-5 text-right">
                <div>
                  <p className="text-xs text-slate-400">本次已放行</p>
                  <p className="mt-1 text-xl font-semibold text-slate-100 tabular-nums">
                    {countAllowedPages(runtimeState.session)}
                  </p>
                </div>
                <div className="h-8 w-px bg-slate-800" />
                <div>
                  <p className="text-xs text-slate-400">已拉回次数</p>
                  <p className="mt-1 text-xl font-semibold text-slate-100 tabular-nums">
                    {runtimeState.session.nudgeCount}
                  </p>
                </div>
              </div>
            </div>

            {/* 当前专注意图卡片 / 行内切换表单 */}
            <div className="mt-6">
              {editingIntent ? (
                <div className="rounded-2xl border border-emerald-500/40 bg-slate-950/70 p-4">
                  <label
                    htmlFor="focus-home-switch-intent"
                    className="block text-xs font-medium text-slate-300"
                  >
                    切换当前专注意图（保留当前计时，自动刷新语义缓存）
                  </label>
                  <input
                    id="focus-home-switch-intent"
                    ref={editInputRef}
                    type="search"
                    name="lock-in-pls-intent-query"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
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
                    className="mt-2 w-full appearance-none rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
                  />

                  {intentSuggestions.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {intentSuggestions.slice(0, 6).map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => {
                            setDraftIntent(tag);
                            editInputRef.current?.focus();
                          }}
                          className="cursor-pointer rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-300 transition-colors duration-150 hover:border-slate-700 hover:text-slate-100"
                        >
                          {tag}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="mt-3 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingIntent(false)}
                      className="cursor-pointer rounded-lg px-3 py-1.5 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSwitchIntent()}
                      disabled={!draftIntent.trim() || busy}
                      className="cursor-pointer rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      确认切换
                    </button>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-slate-800/90 bg-slate-950/60 p-4">
                  <span className="block text-xs font-medium text-slate-400">
                    当前专注意图
                  </span>
                  <p className="mt-1.5 text-lg leading-snug font-semibold break-words text-slate-50 select-text">
                    {runtimeState.session.intent}
                  </p>
                </div>
              )}
            </div>

            {/* 简短温和的回到工作引导 */}
            <p className="mt-5 text-sm leading-relaxed text-slate-400">
              深呼吸一下，刚刚的干扰页已经留在身后。现在可以在地址栏直接打开你需要的文档、代码库或搜索引擎，继续推进上面的目标。
            </p>

            {/* 若本次会话已有记录过的正事参考页（例如原正事 Tab 被关闭降级至此），提供一键直达入口 */}
            {runtimeState.session.onTrackRefs.length > 0 && (
              <div className="mt-5 rounded-2xl border border-slate-800/80 bg-slate-950/40 p-4">
                <span className="block text-xs font-medium text-slate-400">
                  本次访问过的正事页面（点击可继续阅读）
                </span>
                <ul className="mt-2 space-y-1.5">
                  {runtimeState.session.onTrackRefs
                    .slice(-4)
                    .reverse()
                    .map((ref) => (
                      <li key={ref.url}>
                        <a
                          href={ref.url}
                          className="block truncate rounded-lg px-2.5 py-1.5 text-xs text-emerald-300 transition-colors duration-150 hover:bg-slate-900 hover:text-emerald-200"
                          title={ref.url}
                        >
                          {ref.title || ref.url}
                        </a>
                      </li>
                    ))}
                </ul>
              </div>
            )}

            {/* 快捷操作按钮 */}
            <div className="mt-6 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => void handleCompleteFocus()}
                disabled={busy}
                className="flex-1 cursor-pointer rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-55"
              >
                完成任务
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraftIntent(runtimeState.session?.intent ?? '');
                  setEditingIntent(true);
                }}
                disabled={busy}
                className="flex-1 cursor-pointer rounded-xl border border-slate-800 bg-slate-900 px-4 py-2.5 text-sm font-medium text-slate-200 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55"
              >
                切换意图
              </button>
              <button
                type="button"
                onClick={() => void handleCancelFocus()}
                disabled={busy}
                className="cursor-pointer rounded-xl border border-slate-800/80 bg-transparent px-3.5 py-2.5 text-sm font-medium text-slate-400 transition-colors duration-150 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300 disabled:cursor-not-allowed disabled:opacity-55"
              >
                结束专注
              </button>
            </div>
          </section>
        ) : runtimeState.mode === 'leisure' ? (
          /* ======================== LEISURE 态 ======================== */
          <section className="rounded-3xl border border-slate-800/90 bg-slate-900/55 p-8 text-center shadow-2xl">
            <span className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-800/80 px-3 py-1 text-xs font-medium text-slate-300">
              <span className="inline-block h-2 w-2 rounded-full bg-slate-400" />
              纯休闲放行中
            </span>

            <p className="mt-5 text-xs font-medium text-slate-400">
              剩余休闲时间
            </p>
            <p className="mt-1.5 text-4xl font-semibold tracking-tight text-slate-100 tabular-nums">
              {formatRemainingMs((runtimeState.leisureEndAt ?? now) - now)}
            </p>
            <p className="mx-auto mt-3 max-w-sm text-sm leading-relaxed text-slate-400">
              当前处于限时休闲放行模式，访问娱乐或社交站点不会触发任何提醒，到点后将自动恢复空闲态。
            </p>

            <div className="mt-6">
              <button
                type="button"
                onClick={() => void handleEndLeisure()}
                disabled={busy}
                className="cursor-pointer rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-55"
              >
                提前结束休闲
              </button>
            </div>
          </section>
        ) : (
          /* ======================== IDLE 态 ======================== */
          <section className="rounded-3xl border border-slate-800/90 bg-slate-900/55 p-8 shadow-2xl">
            <span className="inline-flex items-center gap-2 rounded-full border border-slate-800 bg-slate-900 px-3 py-1 text-xs font-medium text-slate-400">
              <span className="inline-block h-2 w-2 rounded-full bg-slate-600" />
              当前没有进行中的专注会话
            </span>

            <h1 className="mt-4 text-xl font-semibold tracking-tight text-slate-50">
              准备好开始下一段专注了吗？
            </h1>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-400">
              写下此刻想完成的一件具体小事，偏离目标时我们会温和提醒你回到正轨。
            </p>

            <div className="mt-5">
              <input
                ref={idleInputRef}
                type="search"
                name="lock-in-pls-intent-query"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                value={idleIntentInput}
                onChange={(e) => setIdleIntentInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleStartFocus();
                  }
                }}
                placeholder="例如：查电路仿真报错 / 阅读 React 官方文档"
                className="w-full appearance-none rounded-xl border border-slate-800 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {intentSuggestions.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5">
                {intentSuggestions.map((tag) => {
                  const selected = idleIntentInput.trim() === tag;
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => {
                        setIdleIntentInput(tag);
                        idleInputRef.current?.focus();
                      }}
                      className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                        selected
                          ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                          : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700 hover:text-slate-100'
                      }`}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-4">
              <span className="block text-xs font-medium text-slate-400">
                专注时长
              </span>
              <div
                role="radiogroup"
                aria-label="专注时长"
                className="mt-1.5 grid grid-cols-4 rounded-xl border border-slate-800 bg-slate-950 p-0.5"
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
            </div>

            <button
              type="button"
              onClick={() => void handleStartFocus()}
              disabled={!idleIntentInput.trim() || busy}
              className="mt-5 w-full cursor-pointer rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {busy ? '开启中...' : '开始专注'}
            </button>
          </section>
        )}

        {wrapUpSession !== null && (
          <WrapUpModal
            key={wrapUpSession.id}
            session={wrapUpSession}
            onSave={handleSaveWrapUp}
            onSkip={handleSkipWrapUp}
            onClose={() => setWrapUpSession(null)}
          />
        )}
      </div>
    </main>
  );
}
