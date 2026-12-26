import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { StatusPillIndicator } from '../types/messages';
import type { PillCorner, SessionState } from '../types/state';
import { formatElapsedMs, formatRemainingMs } from '../utils/time';

export interface StatusPillProps {
  session: SessionState;
  indicator?: StatusPillIndicator;
  reason?: string;
  corner?: PillCorner;
  onCornerChange?: (corner: PillCorner) => void | Promise<void>;
  onSwitchIntent: (nextIntent: string) => Promise<void>;
  onCompleteFocus: () => Promise<void>;
  onCancelFocus: () => Promise<void>;
  onTimerExpired?: () => void;
}

const DRAG_THRESHOLD_PX = 6;
const VIEWPORT_MARGIN_PX = 8;

const INDICATOR_DOT_STYLES: Record<StatusPillIndicator, string> = {
  on_track: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.65)]',
  grace: 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.5)]',
  checking: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.6)] motion-safe:animate-pulse',
  off_track: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.65)]',
  degraded: 'bg-slate-400',
};

const INDICATOR_LABELS: Record<StatusPillIndicator, string> = {
  on_track: '专注中',
  grace: '搜索过渡中',
  checking: '语义检测中',
  off_track: '疑似偏离意图',
  degraded: '检测未启用（默认放行）',
};

const CORNER_ANCHOR_CLASSES: Record<PillCorner, string> = {
  'top-left': 'top-4 left-4',
  'top-right': 'top-4 right-4',
  'bottom-left': 'bottom-4 left-4',
  'bottom-right': 'bottom-4 right-4',
};

const CORNER_POPOVER_ORIGIN: Record<PillCorner, string> = {
  'top-left': 'origin-top-left',
  'top-right': 'origin-top-right',
  'bottom-left': 'origin-bottom-left',
  'bottom-right': 'origin-bottom-right',
};

function resolveNearestCorner(
  clientX: number,
  clientY: number,
  viewportWidth: number,
  viewportHeight: number,
): PillCorner {
  const isTop = clientY < viewportHeight / 2;
  const isLeft = clientX < viewportWidth / 2;
  if (isTop) {
    return isLeft ? 'top-left' : 'top-right';
  }
  return isLeft ? 'bottom-left' : 'bottom-right';
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function StatusPill({
  session,
  indicator = 'on_track',
  reason,
  corner = 'bottom-right',
  onCornerChange,
  onSwitchIntent,
  onCompleteFocus,
  onCancelFocus,
  onTimerExpired,
}: StatusPillProps) {
  const [activeCorner, setActiveCorner] = useState<PillCorner>(corner);
  const [isDragging, setIsDragging] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftIntent, setDraftIntent] = useState(session.intent);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const expiredNotifiedRef = useRef(false);
  const suppressClickRef = useRef(false);
  const pendingFlipRectRef = useRef<DOMRect | null>(null);
  const snapCleanupTimerRef = useRef<number | null>(null);

  const clearSuppressClickTimer = () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  };

  // 同步外部存储变更的角落位置
  useEffect(() => {
    setActiveCorner(corner);
  }, [corner]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (activeDragCleanupRef.current) {
        activeDragCleanupRef.current();
        activeDragCleanupRef.current = null;
      }
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      suppressClickRef.current = false;
      if (snapCleanupTimerRef.current !== null) {
        window.clearTimeout(snapCleanupTimerRef.current);
        snapCleanupTimerRef.current = null;
      }
    };
  }, []);

  // 拖拽换角松手后的平滑 FLIP 吸附过渡
  useLayoutEffect(() => {
    const fromRect = pendingFlipRectRef.current;
    const el = rootRef.current;
    if (!fromRect || !el) {
      return;
    }
    pendingFlipRectRef.current = null;

    if (snapCleanupTimerRef.current !== null) {
      window.clearTimeout(snapCleanupTimerRef.current);
      snapCleanupTimerRef.current = null;
    }

    el.style.transition = 'none';
    el.style.transform = '';

    if (prefersReducedMotion()) {
      return;
    }

    const restRect = el.getBoundingClientRect();
    const dx = fromRect.left - restRect.left;
    const dy = fromRect.top - restRect.top;

    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
      el.style.transition = '';
      return;
    }

    el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    // 强制重排以应用起点位移
    void el.offsetWidth;
    el.style.transition = 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
    el.style.transform = 'translate3d(0, 0, 0)';

    snapCleanupTimerRef.current = window.setTimeout(() => {
      if (rootRef.current) {
        rootRef.current.style.transition = '';
        rootRef.current.style.transform = '';
      }
      snapCleanupTimerRef.current = null;
    }, 240);
  }, [activeCorner]);

  // 每秒刷新计时器
  useEffect(() => {
    expiredNotifiedRef.current = false;
    setNow(Date.now());

    const timer = window.setInterval(() => {
      const currentNow = Date.now();
      setNow(currentNow);
      if (
        session.endAt !== undefined &&
        session.endAt <= currentNow &&
        !expiredNotifiedRef.current
      ) {
        expiredNotifiedRef.current = true;
        onTimerExpired?.();
      }
    }, 1000);

    return () => {
      window.clearInterval(timer);
    };
  }, [session.id, session.endAt, onTimerExpired]);

  // 同步外部意图变更
  useEffect(() => {
    if (!editing) {
      setDraftIntent(session.intent);
    }
  }, [session.intent, editing]);

  // 展开行内编辑时自动聚焦并拦截原生 keypress 冒泡
  useEffect(() => {
    const el = inputRef.current;
    if (!editing || !el) return;

    el.focus();
    el.select();

    const stopKeypress = (event: globalThis.KeyboardEvent) => {
      event.stopPropagation();
    };
    el.addEventListener('keypress', stopKeypress);
    return () => {
      el.removeEventListener('keypress', stopKeypress);
    };
  }, [editing]);

  // 点击外部或按 Esc 时收起微型菜单
  useEffect(() => {
    if (!menuOpen) return;

    const handleOutsidePointerDown = (event: globalThis.PointerEvent) => {
      const container = rootRef.current;
      if (!container) return;
      const path = event.composedPath();
      if (!path.includes(container)) {
        setMenuOpen(false);
        setEditing(false);
      }
    };

    const handleEscapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !editing) {
        event.stopPropagation();
        event.preventDefault();
        setMenuOpen(false);
      }
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    window.addEventListener('keydown', handleEscapeKey, true);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      window.removeEventListener('keydown', handleEscapeKey, true);
    };
  }, [menuOpen, editing]);

  const handlePillPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !mountedRef.current) return;
    const currentRoot = rootRef.current;
    if (!currentRoot) return;
    const rootEl: HTMLDivElement = currentRoot;

    if (activeDragCleanupRef.current) {
      activeDragCleanupRef.current();
      activeDragCleanupRef.current = null;
    }

    if (snapCleanupTimerRef.current !== null) {
      window.clearTimeout(snapCleanupTimerRef.current);
      snapCleanupTimerRef.current = null;
    }
    rootEl.style.transition = 'none';
    rootEl.style.transform = '';

    const startX = e.clientX;
    const startY = e.clientY;
    const startRect = rootEl.getBoundingClientRect();
    let dragging = false;
    let cleaned = false;

    const removeWindowDragListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove, true);
      window.removeEventListener('pointerup', finishPointerDrag, true);
      window.removeEventListener('pointercancel', cancelPointerDrag, true);
      window.removeEventListener('blur', handleWindowBlur);
    };

    const cleanupDragResources = (options?: {
      keepSuppressClickDelay?: boolean;
    }) => {
      if (cleaned) return;
      cleaned = true;
      removeWindowDragListeners();
      if (activeDragCleanupRef.current === abortActiveDrag) {
        activeDragCleanupRef.current = null;
      }
      if (!options?.keepSuppressClickDelay) {
        clearSuppressClickTimer();
        suppressClickRef.current = false;
      }
    };

    const abortActiveDrag = () => {
      const wasDragging = dragging;
      dragging = false;
      cleanupDragResources({ keepSuppressClickDelay: false });
      if (rootRef.current) {
        rootRef.current.style.transition = '';
        rootRef.current.style.transform = '';
      }
      if (wasDragging && mountedRef.current) {
        setIsDragging(false);
      }
    };

    function handlePointerMove(moveEv: globalThis.PointerEvent) {
      if (cleaned || !mountedRef.current) {
        abortActiveDrag();
        return;
      }
      const rawDx = moveEv.clientX - startX;
      const rawDy = moveEv.clientY - startY;

      if (!dragging) {
        if (Math.hypot(rawDx, rawDy) <= DRAG_THRESHOLD_PX) {
          return;
        }
        dragging = true;
        suppressClickRef.current = true;
        setIsDragging(true);
        setMenuOpen(false);
        setEditing(false);
        setHovered(false);
      }

      const maxLeft = Math.max(
        VIEWPORT_MARGIN_PX,
        window.innerWidth - startRect.width - VIEWPORT_MARGIN_PX,
      );
      const maxTop = Math.max(
        VIEWPORT_MARGIN_PX,
        window.innerHeight - startRect.height - VIEWPORT_MARGIN_PX,
      );

      const clampedLeft = Math.min(
        maxLeft,
        Math.max(VIEWPORT_MARGIN_PX, startRect.left + rawDx),
      );
      const clampedTop = Math.min(
        maxTop,
        Math.max(VIEWPORT_MARGIN_PX, startRect.top + rawDy),
      );

      const dx = clampedLeft - startRect.left;
      const dy = clampedTop - startRect.top;
      rootEl.style.transition = 'none';
      rootEl.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    }

    function cancelPointerDrag() {
      abortActiveDrag();
    }

    function handleWindowBlur() {
      abortActiveDrag();
    }

    function finishPointerDrag(endEv: globalThis.PointerEvent) {
      if (cleaned || !mountedRef.current) {
        abortActiveDrag();
        return;
      }

      const wasDragging = dragging;
      dragging = false;

      if (!wasDragging) {
        cleanupDragResources({ keepSuppressClickDelay: false });
        return;
      }

      cleanupDragResources({ keepSuppressClickDelay: true });
      setIsDragging(false);
      clearSuppressClickTimer();
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressClickRef.current = false;
      }, 80);

      const dropRect = rootEl.getBoundingClientRect();
      const pointerX = Number.isFinite(endEv.clientX)
        ? endEv.clientX
        : dropRect.left + dropRect.width / 2;
      const pointerY = Number.isFinite(endEv.clientY)
        ? endEv.clientY
        : dropRect.top + dropRect.height / 2;

      const targetCorner = resolveNearestCorner(
        pointerX,
        pointerY,
        window.innerWidth,
        window.innerHeight,
      );

      if (!mountedRef.current) {
        return;
      }

      if (targetCorner !== activeCorner) {
        pendingFlipRectRef.current = dropRect;
        setActiveCorner(targetCorner);
        void onCornerChange?.(targetCorner);
      } else if (!prefersReducedMotion()) {
        rootEl.style.transition =
          'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
        rootEl.style.transform = 'translate3d(0, 0, 0)';
        snapCleanupTimerRef.current = window.setTimeout(() => {
          if (rootRef.current) {
            rootRef.current.style.transition = '';
            rootRef.current.style.transform = '';
          }
          snapCleanupTimerRef.current = null;
        }, 240);
      } else {
        rootEl.style.transition = '';
        rootEl.style.transform = '';
      }
    }

    activeDragCleanupRef.current = abortActiveDrag;
    window.addEventListener('pointermove', handlePointerMove, true);
    window.addEventListener('pointerup', finishPointerDrag, true);
    window.addEventListener('pointercancel', cancelPointerDrag, true);
    window.addEventListener('blur', handleWindowBlur);
  };

  const timeText =
    session.endAt !== undefined
      ? formatRemainingMs(session.endAt - now)
      : formatElapsedMs(now - session.startedAt);

  const stopInputKeyBubble = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
  };

  const handleConfirmSwitch = async () => {
    const trimmed = draftIntent.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onSwitchIntent(trimmed);
      setEditing(false);
      setMenuOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleComplete = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onCompleteFocus();
      setMenuOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onCancelFocus();
      setMenuOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const dotClass = INDICATOR_DOT_STYLES[indicator];
  const statusLabel = INDICATOR_LABELS[indicator];

  const isTop = activeCorner === 'top-left' || activeCorner === 'top-right';
  const isLeft = activeCorner === 'top-left' || activeCorner === 'bottom-left';
  const popoverVerticalClass = isTop ? 'top-full mt-2' : 'bottom-full mb-2';
  const popoverHorizontalClass = isLeft ? 'left-0' : 'right-0';
  const popoverOriginClass = CORNER_POPOVER_ORIGIN[activeCorner];

  return (
    <div
      ref={rootRef}
      onMouseEnter={() => {
        if (!isDragging) setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
      onClickCapture={(e) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      className={`pointer-events-auto fixed ${CORNER_ANCHOR_CLASSES[activeCorner]} z-[2147483640] select-none`}
    >
      {/* 悬停完整意图提示（自适应停靠角落方向，绝不溢出视口） */}
      {hovered && !menuOpen && !isDragging && (
        <div
          className={`lip-surface-card lip-popover-in pointer-events-none absolute ${popoverVerticalClass} ${popoverHorizontalClass} ${popoverOriginClass} w-max max-w-[min(288px,calc(100vw-32px))] rounded-xl px-3 py-2.5 text-slate-100`}
        >
          <div className="flex items-center justify-between gap-3 text-xs text-slate-400">
            <span>{statusLabel}</span>
            <span className="tabular-nums">{timeText}</span>
          </div>
          <p className="mt-1 text-xs leading-relaxed font-medium break-words text-slate-100">
            {session.intent}
          </p>
          {reason && (
            <p className="mt-1.5 border-t border-white/10 pt-1.5 text-xs leading-relaxed text-slate-400">
              {reason}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-500">
            按住胶囊可拖动停靠至屏幕四角
          </p>
        </div>
      )}

      {/* 微型操作菜单（随停靠角落智能向上/向下、向左/向右对齐展开） */}
      {menuOpen && !collapsed && !isDragging && (
        <div
          className={`lip-surface-card lip-popover-in absolute ${popoverVerticalClass} ${popoverHorizontalClass} ${popoverOriginClass} w-[276px] max-w-[calc(100vw-32px)] rounded-2xl p-3.5 text-slate-100`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2.5">
            <div className="flex items-center gap-2">
              <span className={`inline-block h-2 w-2 rounded-full ${dotClass}`} />
              <span className="text-xs font-medium text-slate-300">
                {statusLabel}
              </span>
            </div>
            <span className="text-xs font-semibold text-emerald-400 tabular-nums">
              {session.endAt !== undefined
                ? `剩余 ${timeText}`
                : `已专注 ${timeText}`}
            </span>
          </div>

          {editing ? (
            <div className="mt-3 space-y-2">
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
                value={draftIntent}
                onChange={(e) => setDraftIntent(e.target.value)}
                onKeyUp={stopInputKeyBubble}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleConfirmSwitch();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditing(false);
                  }
                }}
                placeholder="输入新的专注意图..."
                className="w-full appearance-none rounded-lg border border-emerald-500/70 bg-slate-900/95 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="cursor-pointer rounded-lg px-2.5 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-800/80 hover:text-slate-200"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmSwitch()}
                  disabled={!draftIntent.trim() || busy}
                  className="cursor-pointer rounded-lg bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  确认
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="mt-2.5 text-xs leading-relaxed font-medium break-words text-slate-100 select-text">
                {session.intent}
              </p>

              <div className="mt-3 space-y-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setDraftIntent(session.intent);
                    setEditing(true);
                  }}
                  disabled={busy}
                  className="w-full cursor-pointer rounded-xl border border-white/10 bg-slate-900/90 px-3 py-1.5 text-left text-xs font-medium text-slate-200 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800/90"
                >
                  切换意图
                </button>
                <button
                  type="button"
                  onClick={() => void handleComplete()}
                  disabled={busy}
                  className="w-full cursor-pointer rounded-xl bg-emerald-500 px-3 py-1.5 text-left text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400"
                >
                  完成任务
                </button>
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  disabled={busy}
                  className="w-full cursor-pointer rounded-xl border border-white/10 bg-slate-900/90 px-3 py-1.5 text-left text-xs font-medium text-slate-400 transition-colors duration-150 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                >
                  结束专注
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* 折叠小圆点态 vs 半透明胶囊态 */}
      {collapsed ? (
        <button
          key="pill-collapsed"
          type="button"
          onPointerDown={handlePillPointerDown}
          onClick={() => setCollapsed(false)}
          title={`${session.intent} (${timeText}) · 可拖动换角`}
          aria-label={`展开专注状态条：${session.intent}`}
          className={`lip-surface-pill lip-pill-morph flex h-7 w-7 items-center justify-center rounded-full transition-transform duration-150 ${
            isDragging
              ? 'cursor-grabbing scale-105'
              : 'cursor-pointer hover:scale-105'
          }`}
        >
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${dotClass}`} />
        </button>
      ) : (
        <div
          key="pill-expanded"
          onPointerDown={handlePillPointerDown}
          className={`lip-surface-pill lip-pill-morph flex h-8 items-center rounded-full pr-1.5 pl-3 text-slate-100 ${
            isDragging ? 'cursor-grabbing' : ''
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setMenuOpen((prev) => !prev);
              setEditing(false);
            }}
            className={`flex items-center gap-2 pr-1.5 text-xs ${
              isDragging ? 'cursor-grabbing' : 'cursor-pointer'
            }`}
          >
            <span
              className={`inline-block h-2 w-2 shrink-0 rounded-full ${dotClass}`}
            />
            <span className="max-w-[148px] truncate font-medium text-slate-100">
              {session.intent}
            </span>
            <span className="text-slate-400 tabular-nums">{timeText}</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen(false);
              setEditing(false);
              setCollapsed(true);
            }}
            title="收起为圆点"
            aria-label="收起状态条为圆点"
            className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-slate-400 transition-colors duration-150 hover:bg-slate-800 hover:text-slate-200"
          >
            <svg
              viewBox="0 0 16 16"
              fill="none"
              className="h-3 w-3"
              aria-hidden="true"
            >
              <path
                d="M4 8h8"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
      )}
    </div>
  );
}
