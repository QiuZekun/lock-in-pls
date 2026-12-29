import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from 'react';
import type { IntentCardSource } from '../types/messages';
import { isToggleFocusShortcut, parseBoundedMinutes } from '../utils/time';

export interface StartLeisureRequest {
  durationMin?: number;
  untilEndOfDay?: boolean;
}

export interface IntentCardHandle {
  triggerOutsideShake: () => void;
}

export interface IntentCardProps {
  ref?: Ref<IntentCardHandle>;
  source: IntentCardSource;
  /** start: 开启新专注会话；switch: 专注中按 ⌥⇧L 快捷切换意图（保留当前计时） */
  mode?: 'start' | 'switch';
  /** 是否运行在独立内置开机询问页（startup-prompt.html）全屏布局中 */
  standalone?: boolean;
  matchedDomain?: string;
  initialIntent?: string;
  /** 纯本地从当前页 document.title 提取的置顶意图快选建议（零 API 消耗） */
  currentPageSuggestion?: string;
  suggestions: string[];
  onStartFocus: (intent: string, durationMin?: number) => Promise<void>;
  onSwitchIntent?: (intent: string) => Promise<void>;
  onStartLeisure: (options: StartLeisureRequest) => Promise<void>;
  onDismiss: () => void;
  onShortcutToggle?: () => void;
}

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

export function IntentCard({
  ref,
  source,
  mode = 'start',
  standalone = false,
  matchedDomain,
  initialIntent = '',
  currentPageSuggestion,
  suggestions,
  onStartFocus,
  onSwitchIntent,
  onStartLeisure,
  onDismiss,
  onShortcutToggle,
}: IntentCardProps) {
  const [intent, setIntent] = useState(initialIntent);
  const [durationChoice, setDurationChoice] =
    useState<FocusDurationChoice>('unlimited');
  const [customFocusMinInput, setCustomFocusMinInput] = useState('25');

  const [showCustomLeisure, setShowCustomLeisure] = useState(false);
  const [customLeisureMinInput, setCustomLeisureMinInput] = useState('45');

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);
  const [gateHint, setGateHint] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const customFocusInputRef = useRef<HTMLInputElement>(null);
  const customLeisureInputRef = useRef<HTMLInputElement>(null);
  const shakeTimerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);

  const isSwitchMode = mode === 'switch' && source === 'shortcut';
  const isStartupMode = source === 'startup';
  const isPillSource = source === 'pill';
  // high_risk_idle 与 startup 均要求显式表态（隐藏右上角 ×，禁止点空白/Esc/⌥⇧L 直接关闭；startup 保留底部显式「这次先跳过」按钮）；
  // shortcut 与 pill 属于用户主动临时呼出，保持自由关闭
  const isDismissible = source === 'shortcut' || isPillSource;
  const showLeisureExit =
    source === 'high_risk_idle' || isStartupMode || isPillSource;

  const normalizedPageSuggestion = useMemo(() => {
    if (standalone || isSwitchMode || mode !== 'start') {
      return undefined;
    }
    const trimmed = currentPageSuggestion?.trim();
    return trimmed ? trimmed : undefined;
  }, [currentPageSuggestion, isSwitchMode, mode, standalone]);

  const deduplicatedSuggestions = useMemo(
    () =>
      suggestions
        .filter((tag) => tag !== normalizedPageSuggestion)
        .slice(0, 8),
    [normalizedPageSuggestion, suggestions],
  );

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

  // 自动聚焦主意图输入框并绑定原生 keypress 冒泡拦截，防止 B 站 / YouTube 快捷键被触发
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

  // 展开自定义专注时长输入框时自动聚焦选中并阻止宿主页按键冒泡
  useEffect(() => {
    if (isSwitchMode || durationChoice !== 'custom') return;
    const el = customFocusInputRef.current;
    if (!el) return;

    const timer = window.setTimeout(() => {
      el.focus();
      el.select();
    }, 10);

    const stopKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    el.addEventListener('keypress', stopKeypress);

    return () => {
      window.clearTimeout(timer);
      el.removeEventListener('keypress', stopKeypress);
    };
  }, [durationChoice, isSwitchMode]);

  // 展开自定义休闲时长输入框时自动聚焦选中并阻止宿主页按键冒泡
  useEffect(() => {
    if (!showCustomLeisure) return;
    const el = customLeisureInputRef.current;
    if (!el) return;

    const timer = window.setTimeout(() => {
      el.focus();
      el.select();
    }, 10);

    const stopKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    el.addEventListener('keypress', stopKeypress);

    return () => {
      window.clearTimeout(timer);
      el.removeEventListener('keypress', stopKeypress);
    };
  }, [showCustomLeisure]);

  // 捕获阶段键盘监听：拦截 ⌥⇧L（防止 macOS 输入框产生 Ò 并支持二次按键收起）及 Esc 行为
  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isToggleFocusShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) {
          return;
        }
        if (isDismissible) {
          (onShortcutToggle ?? onDismiss)();
        } else {
          triggerGateShake();
        }
        return;
      }

      if (event.key === 'Escape') {
        event.stopPropagation();
        event.preventDefault();
        if (showCustomLeisure) {
          setShowCustomLeisure(false);
          inputRef.current?.focus();
          return;
        }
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
  }, [
    isDismissible,
    onDismiss,
    onShortcutToggle,
    showCustomLeisure,
    triggerGateShake,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      triggerOutsideShake: () => {
        if (isDismissible) {
          inputRef.current?.focus();
        } else {
          triggerGateShake();
        }
      },
    }),
    [isDismissible, triggerGateShake],
  );

  const stopInputKeyBubble = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
  };

  const handleBackdropClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (isDismissible) {
      if (standalone) {
        inputRef.current?.focus();
      } else {
        onDismiss();
      }
      return;
    }
    triggerGateShake();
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

  const handleSubmit = async () => {
    const trimmed = intent.trim();
    if (!trimmed || busy) return;

    if (!isSwitchMode) {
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
      try {
        await onStartFocus(trimmed, resolvedDuration);
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : '开启专注失败，请重试',
        );
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    setErrorMsg(null);
    try {
      if (onSwitchIntent) {
        await onSwitchIntent(trimmed);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : '切换意图失败，请重试',
      );
      setBusy(false);
    }
  };

  const handleSelectLeisure = async (options: StartLeisureRequest) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await onStartLeisure(options);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '开启休闲模式失败');
      setBusy(false);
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
    await handleSelectLeisure({ durationMin: parsedCustomLeisureMin });
  };

  const heading =
    source === 'high_risk_idle'
      ? `准备在 ${matchedDomain ?? '当前站点'} 做什么？`
      : isStartupMode
        ? '刚打开浏览器，现在准备做什么？'
        : isSwitchMode
          ? '切换当前专注意图'
          : '声明本次专注意图';

  const subtitle =
    source === 'high_risk_idle'
      ? '写下本次想做的事开启专注，或给自己一段纯粹的休息时间。'
      : isStartupMode
        ? '花几秒定下本次目标，偏离时温和提醒你；也可以开启纯休闲或先跳过。'
        : isSwitchMode
          ? '更新目标后将保留当前专注计时，并自动刷新页面语义缓存。'
          : '写下此刻想推进的一件事，偏离目标时温和提醒你回到正事。';

  const isSubmitDisabled =
    !intent.trim() ||
    busy ||
    (!isSwitchMode &&
      durationChoice === 'custom' &&
      parsedCustomFocusMin === null);

  const cardElement = (
    <div className="lip-modal-in w-full max-w-[444px]">
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onKeyUp={(e) => e.stopPropagation()}
        className={`lip-surface-card rounded-2xl p-5 text-slate-100 ${
          shaking ? 'lip-shake' : ''
        }`}
      >
        {/* 标题与（快捷键/开机询问模式显示的）关闭/跳过按钮 */}
        <div className="flex items-start justify-between gap-3">
          <div>
            {isSwitchMode && (
              <span className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
                当前专注计时保留中
              </span>
            )}
            {isStartupMode && (
              <span className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" />
                开机主动专注引导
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
              disabled={busy}
              aria-label="关闭窗口"
              title="关闭 (Esc / ⌥⇧L)"
              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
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
              onChange={(e) => {
                setIntent(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
              onKeyUp={stopInputKeyBubble}
              onKeyDown={(e) => {
                if (isToggleFocusShortcut(e.nativeEvent)) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!e.nativeEvent.repeat) {
                    if (isDismissible) {
                      (onShortcutToggle ?? onDismiss)();
                    } else {
                      triggerGateShake();
                    }
                  }
                  return;
                }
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

          {/* 当前页标题 0.5 秒快选芯片 + 高频意图快选标签 */}
          {(Boolean(normalizedPageSuggestion) ||
            deduplicatedSuggestions.length > 0) && (
            <div className="mt-3 space-y-1.5">
              {normalizedPageSuggestion && (
                <div className="flex">
                  <button
                    type="button"
                    data-testid="current-page-intent-chip"
                    onClick={() => {
                      setIntent(normalizedPageSuggestion);
                      if (errorMsg) setErrorMsg(null);
                      inputRef.current?.focus();
                    }}
                    title={`点击填入当前页标题：${normalizedPageSuggestion}`}
                    className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-left text-xs font-medium transition-colors duration-150 ${
                      intent.trim() === normalizedPageSuggestion
                        ? 'border-emerald-400/75 bg-emerald-500/22 text-emerald-200'
                        : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300 hover:border-emerald-400/55 hover:bg-emerald-500/18 hover:text-emerald-200'
                    }`}
                  >
                    <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    <span className="truncate">
                      当前页：{normalizedPageSuggestion}
                    </span>
                  </button>
                </div>
              )}

              {deduplicatedSuggestions.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {deduplicatedSuggestions.map((tag) => {
                    const selected = intent.trim() === tag;
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => {
                          setIntent(tag);
                          if (errorMsg) setErrorMsg(null);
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
            </div>
          )}

          {/* 倒计时选择（仅在开启新会话时展示；支持自定义分钟数 1–480） */}
          {!isSwitchMode && (
            <div className="mt-4">
              <span className="block text-xs font-medium text-slate-400">
                专注时长
              </span>
              <div
                role="radiogroup"
                aria-label="专注时长"
                className="mt-1.5 grid grid-cols-5 rounded-xl border border-white/10 bg-slate-900/95 p-0.5"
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
                <div className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-900/75 px-3 py-2">
                  <span className="text-xs text-slate-400">
                    自定义时长（{MIN_CUSTOM_FOCUS_MIN}–{MAX_CUSTOM_FOCUS_MIN}）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={customFocusInputRef}
                      type="search"
                      inputMode="numeric"
                      name="lock-in-pls-custom-focus-min"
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
                      onKeyUp={stopInputKeyBubble}
                      onKeyDown={(e) => {
                        if (isToggleFocusShortcut(e.nativeEvent)) {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!e.nativeEvent.repeat) {
                            if (isDismissible) {
                              (onShortcutToggle ?? onDismiss)();
                            } else {
                              triggerGateShake();
                            }
                          }
                          return;
                        }
                        e.stopPropagation();
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (parsedCustomFocusMin === null) {
                            setErrorMsg(
                              `请输入 ${MIN_CUSTOM_FOCUS_MIN}–${MAX_CUSTOM_FOCUS_MIN} 之间的专注分钟数`,
                            );
                            return;
                          }
                          if (!intent.trim()) {
                            inputRef.current?.focus();
                            return;
                          }
                          void handleSubmit();
                        }
                      }}
                      placeholder="25"
                      className={`w-16 appearance-none rounded-lg border bg-slate-950 px-2.5 py-1 text-right text-xs font-medium text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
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
          )}

          {/* 主提交按钮 */}
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={isSubmitDisabled}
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
              {isStartupMode
                ? '请填写本次目标开启专注、选择纯休闲，或点击下方「这次先跳过」'
                : '请填写本次目标开启专注，或选择下方纯休闲放行'}
            </p>
          )}

          {/* 高危站空闲态与浏览器开机询问态均显示底部纯休闲出口（15m / 30m / 今日结束前 / 自定义） */}
          {showLeisureExit && (
            <div className="mt-3.5 border-t border-white/10 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-slate-400">
                  现在只想休息一下？
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() =>
                      void handleSelectLeisure({ durationMin: 15 })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200 disabled:opacity-50"
                  >
                    15 分钟
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleSelectLeisure({ durationMin: 30 })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200 disabled:opacity-50"
                  >
                    30 分钟
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleSelectLeisure({ untilEndOfDay: true })
                    }
                    disabled={busy}
                    className="cursor-pointer rounded-lg px-2 py-1 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200 disabled:opacity-50"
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
                        : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                    }`}
                  >
                    自定义
                  </button>
                </div>
              </div>

              {showCustomLeisure && (
                <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-white/10 bg-slate-900/75 px-3 py-2">
                  <span className="text-xs text-slate-400">
                    休闲时长（{MIN_CUSTOM_LEISURE_MIN}–{MAX_CUSTOM_LEISURE_MIN}）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <input
                      ref={customLeisureInputRef}
                      type="search"
                      inputMode="numeric"
                      name="lock-in-pls-custom-leisure-min"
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
                      onKeyUp={stopInputKeyBubble}
                      onKeyDown={(e) => {
                        if (isToggleFocusShortcut(e.nativeEvent)) {
                          e.preventDefault();
                          e.stopPropagation();
                          if (!e.nativeEvent.repeat) {
                            if (isDismissible) {
                              (onShortcutToggle ?? onDismiss)();
                            } else {
                              triggerGateShake();
                            }
                          }
                          return;
                        }
                        e.stopPropagation();
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void handleConfirmCustomLeisure();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setShowCustomLeisure(false);
                          inputRef.current?.focus();
                        }
                      }}
                      placeholder="45"
                      className={`w-16 appearance-none rounded-lg border bg-slate-950 px-2.5 py-1 text-right text-xs font-medium text-slate-100 tabular-nums transition-colors duration-150 focus:outline-none ${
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
                      className="ml-1 cursor-pointer rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-100 transition-colors duration-150 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      确定
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 开机主动询问专属弱化第 3 出口：「这次先跳过」（需显式点击，本次启动不再重复弹出） */}
          {isStartupMode && (
            <div className="mt-3 flex justify-center border-t border-white/8 pt-2.5">
              <button
                type="button"
                onClick={onDismiss}
                disabled={busy}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1 text-xs font-medium text-slate-500 transition-colors duration-150 hover:bg-slate-900/90 hover:text-slate-300 disabled:opacity-50"
              >
                <span>这次先跳过</span>
              </button>
            </div>
          )}
      </div>
    </div>
  );

  if (standalone) {
    return (
      <div
        role="dialog"
        aria-modal="false"
        aria-label={heading}
        onClick={handleBackdropClick}
        className="flex w-full justify-center select-none"
      >
        {cardElement}
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={heading}
      onClick={handleBackdropClick}
      className="lip-backdrop-in pointer-events-auto fixed inset-0 z-[2147483646] flex items-center justify-center bg-slate-950/68 p-4 backdrop-blur-sm select-none"
    >
      {cardElement}
    </div>
  );
}
