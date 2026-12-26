import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ShieldTriggerReason } from '../types/messages';
import type { OnTrackRef } from '../types/state';
import {
  formatElapsedMs,
  formatRemainingMs,
  formatSnoozeButtonLabel,
} from '../utils/time';

export interface FullscreenShieldProps {
  intent: string;
  reason: string;
  startedAt: number;
  endAt?: number;
  trigger: ShieldTriggerReason;
  snoozeSec: number;
  /** 当前页面是否支持可搜索门户首页首次「刷新首页去搜正事」豁免 */
  canReloadPortal?: boolean;
  onTrackRefs?: readonly OnTrackRef[];
  onBackToWork: () => Promise<void>;
  onWhitelist: () => Promise<void>;
  onSnooze: () => Promise<void>;
  onSwitchIntent?: (nextIntent: string) => Promise<void>;
}

const TRIGGER_LABELS: Record<ShieldTriggerReason, string> = {
  soft_nudge_timeout: '提醒倒计时结束，仍停留在当前页面',
  consecutive_off_track: '连续打开了多个偏离意图的页面',
  snooze_expired: '暂停时间已到，准备回到正事了吗',
};

/**
 * 静默尝试暂停宿主页面中正在播放的 <video> / <audio>，防止遮罩背后继续出声
 */
export function pauseHostPageMedia(doc: Document = document): void {
  try {
    const mediaNodes = doc.querySelectorAll('video, audio');
    for (const node of mediaNodes) {
      try {
        const media = node as HTMLMediaElement;
        if (typeof media.pause === 'function' && !media.paused) {
          media.pause();
        }
      } catch {
        // 静默忽略跨域或受限媒体节点异常
      }
    }
  } catch {
    // 静默忽略 DOM 查询异常
  }
}

function formatRefHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

export function FullscreenShield({
  intent,
  reason,
  startedAt,
  endAt,
  trigger,
  snoozeSec,
  canReloadPortal = false,
  onTrackRefs = [],
  onBackToWork,
  onWhitelist,
  onSnooze,
  onSwitchIntent,
}: FullscreenShieldProps) {
  const [now, setNow] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<
    'back' | 'whitelist' | 'snooze' | 'switch' | null
  >(null);

  // 行内切换意图状态
  const [editingIntent, setEditingIntent] = useState(false);
  const [draftIntent, setDraftIntent] = useState(intent);
  const [switchError, setSwitchError] = useState<string | null>(null);

  // 最近正事页面折叠状态（默认紧凑展开，最多展示最新 3 条）
  const [refsCollapsed, setRefsCollapsed] = useState(false);

  // 门禁误触（点击空白处 / 按 Esc）轻抖引导状态
  const [shaking, setShaking] = useState(false);
  const [gateHint, setGateHint] = useState(false);

  const primaryBtnRef = useRef<HTMLButtonElement>(null);
  const whitelistBtnRef = useRef<HTMLButtonElement>(null);
  const snoozeBtnRef = useRef<HTMLButtonElement>(null);
  const switchInputRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const shakeTimerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const busyRef = useRef(false);

  busyRef.current = busyAction !== null;

  const recentRefs = useMemo(() => {
    const seen = new Set<string>();
    const unique: OnTrackRef[] = [];
    for (let i = onTrackRefs.length - 1; i >= 0; i -= 1) {
      const item = onTrackRefs[i];
      if (!item?.url || seen.has(item.url)) continue;
      seen.add(item.url);
      unique.push(item);
      if (unique.length >= 3) break;
    }
    return unique;
  }, [onTrackRefs]);

  useEffect(() => {
    if (!editingIntent) {
      setDraftIntent(intent);
    }
  }, [intent, editingIntent]);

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

  const triggerGateFeedback = useCallback(() => {
    if (shakeTimerRef.current !== null) {
      window.clearTimeout(shakeTimerRef.current);
    }
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
    }

    setShaking(false);
    // 下一帧重挂 lip-shake 确保连续点击/按键也能每次稳定触发 250ms 轻抖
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

    if (editingIntent) {
      switchInputRef.current?.focus();
    } else {
      primaryBtnRef.current?.focus();
    }
  }, [editingIntent]);

  const handleBackToWork = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction('back');
    try {
      await onBackToWork();
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [onBackToWork]);

  const handleWhitelist = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction('whitelist');
    try {
      await onWhitelist();
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [onWhitelist]);

  const handleSnooze = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction('snooze');
    try {
      await onSnooze();
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [onSnooze]);

  const handleConfirmSwitchIntent = useCallback(async () => {
    if (!onSwitchIntent || busyRef.current) return;
    const trimmed = draftIntent.trim();
    if (!trimmed) return;
    if (trimmed === intent.trim()) {
      setEditingIntent(false);
      setSwitchError(null);
      window.setTimeout(() => primaryBtnRef.current?.focus(), 10);
      return;
    }

    busyRef.current = true;
    setBusyAction('switch');
    setSwitchError(null);
    try {
      await onSwitchIntent(trimmed);
      setEditingIntent(false);
    } catch (err) {
      setSwitchError(
        err instanceof Error ? err.message : '切换意图失败，请重试',
      );
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  }, [draftIntent, intent, onSwitchIntent]);

  // 1. 弹出时静默暂停宿主页面音视频，并拦截遮罩存续期间的延迟自动播放
  useEffect(() => {
    pauseHostPageMedia(document);
    const retryFast = window.setTimeout(() => pauseHostPageMedia(document), 250);
    const retrySlow = window.setTimeout(() => pauseHostPageMedia(document), 800);

    const handleHostMediaPlay = (event: Event) => {
      const target = event.target;
      if (
        target instanceof HTMLMediaElement &&
        typeof target.pause === 'function'
      ) {
        try {
          target.pause();
        } catch {
          // 静默忽略受限媒体节点
        }
      }
    };

    document.addEventListener('play', handleHostMediaPlay, true);

    return () => {
      window.clearTimeout(retryFast);
      window.clearTimeout(retrySlow);
      document.removeEventListener('play', handleHostMediaPlay, true);
    };
  }, []);

  // 2. 自动聚焦主按钮「回到正事」并移除宿主页活跃焦点
  useEffect(() => {
    try {
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement.tagName.toLowerCase() !== 'lock-in-pls-ui'
      ) {
        document.activeElement.blur();
      }
    } catch {
      // Ignore blur errors
    }

    const focusTimer = window.setTimeout(() => {
      primaryBtnRef.current?.focus();
    }, 15);

    return () => {
      window.clearTimeout(focusTimer);
    };
  }, []);

  // 2.1 展开行内切换意图输入框时自动聚焦选中
  useEffect(() => {
    if (!editingIntent) return;
    const timer = window.setTimeout(() => {
      switchInputRef.current?.focus();
      switchInputRef.current?.select();
    }, 10);
    return () => {
      window.clearTimeout(timer);
    };
  }, [editingIntent]);

  // 3. 每秒更新已专注时长显示
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [startedAt]);

  // 4. 强制门禁键盘拦截：禁止 Esc 关闭（触发轻抖引导），支持 Enter 触发「回到正事」，行内编辑时放行文本输入但隔绝宿主页
  useEffect(() => {
    const blockEvent = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
    };

    const hasSystemModifier = (event: KeyboardEvent): boolean =>
      event.metaKey || event.ctrlKey || event.altKey;

    const isInsideSwitchInput = (event: KeyboardEvent): boolean => {
      if (!switchInputRef.current) return false;
      const path =
        typeof event.composedPath === 'function' ? event.composedPath() : [];
      return (
        path.includes(switchInputRef.current) ||
        event.target === switchInputRef.current
      );
    };

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      // 若正在行内输入新意图，放行输入框内正常打字/选区/输入法，同时隔绝事件冒泡至宿主页
      if (editingIntent && isInsideSwitchInput(event)) {
        event.stopPropagation();
        if (event.key === 'Escape' && !event.isComposing) {
          event.preventDefault();
          setEditingIntent(false);
          setSwitchError(null);
          window.setTimeout(() => primaryBtnRef.current?.focus(), 10);
          return;
        }
        if (
          event.key === 'Enter' &&
          !event.isComposing &&
          !hasSystemModifier(event)
        ) {
          event.preventDefault();
          void handleConfirmSwitchIntent();
        }
        return;
      }

      // 保留浏览器/系统级组合快捷键（如 Cmd+T / Cmd+W / Cmd+L）
      if (hasSystemModifier(event)) {
        event.stopPropagation();
        return;
      }

      if (event.key === 'Escape') {
        blockEvent(event);
        if (editingIntent) {
          setEditingIntent(false);
          setSwitchError(null);
          window.setTimeout(() => primaryBtnRef.current?.focus(), 10);
        } else {
          triggerGateFeedback();
        }
        return;
      }

      const path =
        typeof event.composedPath === 'function' ? event.composedPath() : [];
      const isWhitelistFocused =
        whitelistBtnRef.current !== null &&
        path.includes(whitelistBtnRef.current);
      const isSnoozeFocused =
        snoozeBtnRef.current !== null && path.includes(snoozeBtnRef.current);
      const isPrimaryFocused =
        primaryBtnRef.current !== null && path.includes(primaryBtnRef.current);

      const focusedAnchor = path.find(
        (node): node is HTMLAnchorElement =>
          node instanceof HTMLAnchorElement && Boolean(node.href),
      );
      const focusedOtherButton = path.find(
        (node): node is HTMLButtonElement =>
          node instanceof HTMLButtonElement &&
          node !== primaryBtnRef.current &&
          node !== whitelistBtnRef.current &&
          node !== snoozeBtnRef.current,
      );

      if (event.key === 'Enter' && !event.isComposing) {
        if (focusedAnchor) {
          event.stopPropagation();
          return;
        }
        if (focusedOtherButton && !focusedOtherButton.disabled) {
          blockEvent(event);
          focusedOtherButton.click();
          return;
        }
        blockEvent(event);
        if (isWhitelistFocused) {
          void handleWhitelist();
        } else if (isSnoozeFocused) {
          void handleSnooze();
        } else {
          void handleBackToWork();
        }
        return;
      }

      if (event.key === ' ' || event.key === 'Spacebar') {
        blockEvent(event);
        if (focusedOtherButton && !focusedOtherButton.disabled) {
          focusedOtherButton.click();
        } else if (isWhitelistFocused) {
          void handleWhitelist();
        } else if (isSnoozeFocused) {
          void handleSnooze();
        } else if (isPrimaryFocused) {
          void handleBackToWork();
        }
        return;
      }

      if (event.key === 'Tab') {
        const container = cardRef.current;
        const focusables = container
          ? Array.from(
              container.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), a[href]',
              ),
            )
          : [];

        blockEvent(event);
        if (focusables.length === 0) return;

        const currentIdx = focusables.findIndex((el) => path.includes(el));
        const delta = event.shiftKey ? -1 : 1;
        const nextIdx =
          currentIdx === -1
            ? 0
            : (currentIdx + delta + focusables.length) % focusables.length;
        focusables[nextIdx]?.focus();
        return;
      }

      // 拦截其余单键（如 f / m / k / j / l / 方向键等），杜绝触发 B 站 / YouTube 网页快捷键
      blockEvent(event);
    };

    const handleCaptureKeyUpOrPress = (event: KeyboardEvent) => {
      if (editingIntent && isInsideSwitchInput(event)) {
        event.stopPropagation();
        return;
      }
      if (hasSystemModifier(event)) {
        event.stopPropagation();
        return;
      }
      blockEvent(event);
    };

    window.addEventListener('keydown', handleCaptureKeyDown, true);
    window.addEventListener('keyup', handleCaptureKeyUpOrPress, true);
    window.addEventListener('keypress', handleCaptureKeyUpOrPress, true);

    return () => {
      window.removeEventListener('keydown', handleCaptureKeyDown, true);
      window.removeEventListener('keyup', handleCaptureKeyUpOrPress, true);
      window.removeEventListener('keypress', handleCaptureKeyUpOrPress, true);
    };
  }, [
    editingIntent,
    handleBackToWork,
    handleConfirmSwitchIntent,
    handleSnooze,
    handleWhitelist,
    triggerGateFeedback,
  ]);

  const elapsedText = formatElapsedMs(now - startedAt);
  const remainingText =
    endAt !== undefined ? formatRemainingMs(endAt - now) : null;
  const snoozeLabel = formatSnoozeButtonLabel(snoozeSec);
  const triggerLabel = TRIGGER_LABELS[trigger];

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-label="偏离专注意图全屏提醒"
      onClick={(e) => {
        e.stopPropagation();
        triggerGateFeedback();
      }}
      className="lip-backdrop-in pointer-events-auto fixed inset-0 z-[2147483647] flex items-center justify-center bg-slate-950/84 p-6 backdrop-blur-xl select-none"
    >
      <div className="lip-modal-in w-full max-w-[468px]">
        <div
          ref={cardRef}
          onClick={(e) => e.stopPropagation()}
          className={`lip-surface-card rounded-3xl p-6 text-slate-100 sm:p-7 ${
            shaking ? 'lip-shake' : ''
          }`}
        >
          {/* 触发原因标签 + 本次已专注时长 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 rounded-full border border-amber-400/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
              <span className="inline-block h-2 w-2 rounded-full bg-amber-400" />
              {triggerLabel}
            </span>
            <span className="text-xs font-medium text-slate-400 tabular-nums">
              已专注 {elapsedText}
              {remainingText ? ` · 剩余 ${remainingText}` : ''}
            </span>
          </div>

          {/* 主标题 */}
          <h2 className="mt-5 text-xl font-semibold tracking-tight text-slate-50">
            先停一下，回到刚刚定下的正事？
          </h2>

          {/* AI 一句话跑偏理由 */}
          <p className="mt-2 text-sm leading-relaxed text-slate-300">
            {reason || '当前页面内容与本次专注意图关联较弱。'}
          </p>

          {/* 当前专注意图展示卡 + 克制弱化的行内「切换意图」入口 */}
          <div className="mt-5 rounded-2xl border border-white/10 bg-slate-900/75 px-4 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-400">
                {editingIntent ? '切换当前专注意图（保留计时）' : '本次专注意图'}
              </span>
              {onSwitchIntent && !editingIntent && (
                <button
                  type="button"
                  onClick={() => {
                    setDraftIntent(intent);
                    setSwitchError(null);
                    setEditingIntent(true);
                  }}
                  disabled={busyAction !== null}
                  className="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  切换意图
                </button>
              )}
            </div>

            {editingIntent ? (
              <div className="mt-2 space-y-2">
                <input
                  ref={switchInputRef}
                  type="search"
                  name="lock-in-pls-shield-switch-intent"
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
                  placeholder="输入已转向的新正事目标..."
                  className="w-full appearance-none rounded-xl border border-emerald-500/70 bg-slate-950/90 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
                />
                {switchError && (
                  <p className="text-xs text-rose-300">{switchError}</p>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500">
                    更新后自动重新评估本页
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingIntent(false);
                        setSwitchError(null);
                        window.setTimeout(
                          () => primaryBtnRef.current?.focus(),
                          10,
                        );
                      }}
                      disabled={busyAction !== null}
                      className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleConfirmSwitchIntent()}
                      disabled={
                        !draftIntent.trim() ||
                        draftIntent.trim() === intent.trim() ||
                        busyAction !== null
                      }
                      className="cursor-pointer rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {busyAction === 'switch' ? '更新中...' : '确认更新'}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <p className="mt-1 text-base leading-snug font-semibold break-words text-emerald-300 select-text">
                {intent}
              </p>
            )}
          </div>

          {/* 三个明确行动主出口 */}
          <div className="mt-5 space-y-2.5">
            <button
              ref={primaryBtnRef}
              type="button"
              autoFocus
              onClick={() => void handleBackToWork()}
              disabled={busyAction !== null}
              className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 focus:ring-2 focus:ring-emerald-300 focus:ring-offset-2 focus:ring-offset-slate-950 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            >
              <span>
                {busyAction === 'back'
                  ? canReloadPortal
                    ? '正在刷新首页...'
                    : '正在回到正事...'
                  : canReloadPortal
                    ? '刷新首页去搜正事'
                    : '回到正事'}
              </span>
              {busyAction === null && (
                <kbd className="rounded border border-slate-950/25 bg-slate-950/15 px-1.5 py-0.5 font-sans text-xs font-medium text-slate-900">
                  Enter ↵
                </kbd>
              )}
            </button>

            {canReloadPortal && (
              <p className="text-center text-xs text-slate-400">
                刷新主页回到搜索起点，本次首页仅重置 1 次
              </p>
            )}

            <div className="grid grid-cols-2 gap-2.5">
              <button
                ref={whitelistBtnRef}
                type="button"
                onClick={() => void handleWhitelist()}
                disabled={busyAction !== null}
                className="cursor-pointer rounded-xl border border-white/10 bg-slate-900/90 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-50 focus:ring-2 focus:ring-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
              >
                {busyAction === 'whitelist' ? '标记中...' : '这页算正事'}
              </button>
              <button
                ref={snoozeBtnRef}
                type="button"
                onClick={() => void handleSnooze()}
                disabled={busyAction !== null}
                className="cursor-pointer rounded-xl border border-white/10 bg-slate-900/90 px-3.5 py-2.5 text-sm font-medium text-slate-400 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-200 focus:ring-2 focus:ring-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
              >
                {busyAction === 'snooze' ? '处理中...' : snoozeLabel}
              </button>
            </div>
          </div>

          {gateHint && (
            <p
              role="status"
              className="mt-3 text-center text-xs text-amber-300/90"
            >
              请先选择一项操作，继续专注或调整当前意图
            </p>
          )}

          {/* 最近正事页面直达列表（最多 3 条，紧凑可折叠） */}
          {recentRefs.length > 0 && (
            <div className="mt-5 border-t border-white/10 pt-3.5">
              <button
                type="button"
                onClick={() => setRefsCollapsed((prev) => !prev)}
                className="flex w-full cursor-pointer items-center justify-between text-xs font-medium text-slate-400 transition-colors duration-150 hover:text-slate-200"
              >
                <span>最近正事页面（{recentRefs.length}）</span>
                <span className="text-[11px] text-slate-500">
                  {refsCollapsed ? '展开 ▾' : '收起 ▴'}
                </span>
              </button>

              {!refsCollapsed && (
                <ul className="mt-2 space-y-1">
                  {recentRefs.map((ref) => (
                    <li key={ref.url}>
                      <a
                        href={ref.url}
                        title={ref.url}
                        className="group flex items-center justify-between gap-2 rounded-xl border border-transparent bg-slate-900/60 px-3 py-1.5 text-xs transition-colors duration-150 hover:border-white/10 hover:bg-slate-900"
                      >
                        <span className="truncate font-medium text-slate-200 group-hover:text-emerald-300">
                          {ref.title || ref.url}
                        </span>
                        <span className="shrink-0 text-[11px] text-slate-500 group-hover:text-emerald-400/80">
                          {formatRefHostname(ref.url)} →
                        </span>
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
