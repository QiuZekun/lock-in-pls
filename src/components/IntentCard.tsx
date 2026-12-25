import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

export interface IntentCardProps {
  source: 'shortcut' | 'high_risk_idle';
  /** start: 开启新专注会话；switch: 专注中按 ⌥⇧L 快捷切换意图（保留当前计时） */
  mode?: 'start' | 'switch';
  matchedDomain?: string;
  initialIntent?: string;
  suggestions: string[];
  onStartFocus: (intent: string, durationMin?: number) => Promise<void>;
  onSwitchIntent?: (intent: string) => Promise<void>;
  onStartLeisure: (durationMin: number) => Promise<void>;
  onDismiss: () => void;
}

const DURATION_OPTIONS: ReadonlyArray<{
  label: string;
  value: number | undefined;
}> = [
  { label: '不限时', value: undefined },
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '60 分钟', value: 60 },
];

export function IntentCard({
  source,
  mode = 'start',
  matchedDomain,
  initialIntent = '',
  suggestions,
  onStartFocus,
  onSwitchIntent,
  onStartLeisure,
  onDismiss,
}: IntentCardProps) {
  const [intent, setIntent] = useState(initialIntent);
  const [durationMin, setDurationMin] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);
  const [gateHint, setGateHint] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const shakeTimerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);

  const isSwitchMode = mode === 'switch' && source === 'shortcut';
  // high_risk_idle 为强制表态门禁（必须选开启专注或纯休闲，不可点空白/×/Esc 绕过）；shortcut 保持可随时关闭
  const isDismissible = source === 'shortcut';

  useEffect(() => {
    setIntent(initialIntent);
  }, [initialIntent, mode, source]);

  useEffect(() => {
    return () => {
      if (shakeTimerRef.current !== null) {
        window.clearTimeout(shakeTimerRef.current);
      }
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
      }
    };
  }, []);

  const triggerGateShake = useCallback(() => {
    if (shakeTimerRef.current !== null) {
      window.clearTimeout(shakeTimerRef.current);
    }
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
    }

    setShaking(false);
    window.requestAnimationFrame(() => {
      setShaking(true);
      shakeTimerRef.current = window.setTimeout(() => {
        setShaking(false);
      }, 260);
    });

    setGateHint(true);
    hintTimerRef.current = window.setTimeout(() => {
      setGateHint(false);
    }, 1800);

    inputRef.current?.focus();
  }, []);

  // 自动聚焦并绑定原生 keypress 冒泡拦截，防止 B 站 / YouTube 快捷键被触发
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;

    const focusTimer = window.setTimeout(() => {
      el.focus();
      if (initialIntent) {
        el.select();
      }
    }, 10);

    const stopKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    el.addEventListener('keypress', stopKeypress);

    return () => {
      window.clearTimeout(focusTimer);
      el.removeEventListener('keypress', stopKeypress);
    };
  }, [initialIntent, isSwitchMode]);

  // Esc 行为：shortcut 模式允许直接关闭；high_risk_idle 模式触发轻抖并引导焦点回到输入框
  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        if (isDismissible) {
          onDismiss();
        } else {
          triggerGateShake();
        }
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleWindowKeyDown, true);
    };
  }, [isDismissible, onDismiss, triggerGateShake]);

  const stopInputKeyBubble = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
  };

  const handleBackdropClick = () => {
    if (isDismissible) {
      onDismiss();
    } else {
      triggerGateShake();
    }
  };

  const handleSubmit = async () => {
    const trimmed = intent.trim();
    if (!trimmed || busy) return;

    setBusy(true);
    setErrorMsg(null);
    try {
      if (isSwitchMode && onSwitchIntent) {
        await onSwitchIntent(trimmed);
      } else {
        await onStartFocus(trimmed, durationMin);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isSwitchMode
            ? '切换意图失败，请重试'
            : '开启专注失败，请重试',
      );
      setBusy(false);
    }
  };

  const handleSelectLeisure = async (minutes: number) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await onStartLeisure(minutes);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '开启休闲模式失败');
      setBusy(false);
    }
  };

  const heading =
    source === 'high_risk_idle'
      ? `准备在 ${matchedDomain ?? '当前站点'} 做什么？`
      : isSwitchMode
        ? '切换当前专注意图'
        : '声明本次专注意图';

  const subtitle =
    source === 'high_risk_idle'
      ? '写下本次想做的事开启专注，或给自己一段纯粹的休息时间。'
      : isSwitchMode
        ? '更新目标后将保留当前专注计时，并自动刷新页面语义缓存。'
        : '写下此刻想推进的一件事，偏离目标时温和提醒你回到正事。';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      onClick={handleBackdropClick}
      className="lip-backdrop-in pointer-events-auto fixed inset-0 z-[2147483646] flex items-center justify-center bg-slate-950/68 p-4 backdrop-blur-sm select-none"
    >
      <div className="lip-modal-in w-full max-w-[436px]">
        <div
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onKeyUp={(e) => e.stopPropagation()}
          className={`lip-surface-card rounded-2xl p-5 text-slate-100 ${
            shaking ? 'lip-shake' : ''
          }`}
        >
          {/* 标题与（仅快捷键模式显示的）关闭按钮 */}
          <div className="flex items-start justify-between gap-3">
            <div>
              {isSwitchMode && (
                <span className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  当前专注计时保留中
                </span>
              )}
              <h2 className="text-lg font-semibold tracking-tight text-slate-50">
                {heading}
              </h2>
              <p className="mt-1 text-sm leading-relaxed text-slate-400">
                {subtitle}
              </p>
            </div>
            {isDismissible && (
              <button
                type="button"
                onClick={onDismiss}
                aria-label="关闭窗口"
                title="关闭 (Esc / ⌥⇧L)"
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
              >
                <svg
                  viewBox="0 0 16 16"
                  fill="none"
                  className="h-4 w-4"
                  aria-hidden="true"
                >
                  <path
                    d="M4.5 4.5l7 7M11.5 4.5l-7 7"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            )}
          </div>

          {errorMsg && (
            <p className="mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {errorMsg}
            </p>
          )}

          {/* 意图输入框（防 macOS iCloud / 密码管理器自动填充遮挡） */}
          <div className="mt-4">
            <input
              ref={inputRef}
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
              value={intent}
              onChange={(e) => setIntent(e.target.value)}
              onKeyUp={stopInputKeyBubble}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSubmit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  if (isDismissible) {
                    onDismiss();
                  } else {
                    triggerGateShake();
                  }
                }
              }}
              placeholder={
                isSwitchMode
                  ? '输入接下来准备推进的正事目标...'
                  : '例如：查电路仿真报错 / 看公开课第 3 讲'
              }
              className="w-full appearance-none rounded-xl border border-white/12 bg-slate-900/95 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 transition-colors duration-150 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          {/* 高频意图快选标签 */}
          {suggestions.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {suggestions.slice(0, 8).map((tag) => {
                const selected = intent.trim() === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => {
                      setIntent(tag);
                      inputRef.current?.focus();
                    }}
                    className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${
                      selected
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                        : 'border-white/10 bg-slate-900/80 text-slate-300 hover:border-white/20 hover:text-slate-100'
                    }`}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
          )}

          {/* 倒计时选择（仅在开启新会话时展示；快捷切换意图模式保留原会话计时） */}
          {!isSwitchMode && (
            <div className="mt-4">
              <span className="block text-xs font-medium text-slate-400">
                专注时长
              </span>
              <div
                role="radiogroup"
                aria-label="专注时长"
                className="mt-1.5 grid grid-cols-4 rounded-xl border border-white/10 bg-slate-900/95 p-0.5"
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
          )}

          {/* 主提交按钮 */}
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={!intent.trim() || busy}
            className="mt-4 flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span>
              {busy
                ? isSwitchMode
                  ? '正在更新...'
                  : '正在开启...'
                : isSwitchMode
                  ? '确认切换意图'
                  : '开始专注'}
            </span>
            {!busy && (
              <kbd className="rounded border border-slate-950/25 bg-slate-950/15 px-1.5 py-0.5 font-sans text-xs font-medium text-slate-900">
                Enter
              </kbd>
            )}
          </button>

          {gateHint && !isDismissible && (
            <p
              role="status"
              className="mt-2.5 text-center text-xs text-amber-300/90"
            >
              请填写本次目标开启专注，或选择下方纯休闲放行
            </p>
          )}

          {/* 仅在 idle 态访问高危站弹窗时显示底部弱化纯休闲出口 */}
          {source === 'high_risk_idle' && (
            <div className="mt-3.5 flex items-center justify-between border-t border-white/10 pt-3">
              <span className="text-xs text-slate-400">现在只想休息一下？</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleSelectLeisure(15)}
                  disabled={busy}
                  className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
                >
                  纯休闲 15 分钟
                </button>
                <button
                  type="button"
                  onClick={() => void handleSelectLeisure(30)}
                  disabled={busy}
                  className="cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
                >
                  纯休闲 30 分钟
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
