import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { StatusPillIndicator } from '../types/messages';
import type { SessionState } from '../types/state';
import { formatElapsedMs, formatRemainingMs } from '../utils/time';

export interface StatusPillProps {
  session: SessionState;
  indicator?: StatusPillIndicator;
  reason?: string;
  onSwitchIntent: (nextIntent: string) => Promise<void>;
  onCompleteFocus: () => Promise<void>;
  onCancelFocus: () => Promise<void>;
  onTimerExpired?: () => void;
}

const INDICATOR_DOT_STYLES: Record<StatusPillIndicator, string> = {
  on_track: 'bg-emerald-400',
  grace: 'bg-emerald-400',
  checking: 'bg-sky-400 motion-safe:animate-pulse',
  off_track: 'bg-amber-400',
  degraded: 'bg-slate-400',
};

const INDICATOR_LABELS: Record<StatusPillIndicator, string> = {
  on_track: '专注中',
  grace: '搜索过渡中',
  checking: '语义检测中',
  off_track: '疑似偏离意图',
  degraded: '检测降级放行',
};

export function StatusPill({
  session,
  indicator = 'on_track',
  reason,
  onSwitchIntent,
  onCompleteFocus,
  onCancelFocus,
  onTimerExpired,
}: StatusPillProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftIntent, setDraftIntent] = useState(session.intent);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const expiredNotifiedRef = useRef(false);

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

  // 展开行内编辑时自动聚焦并绑定原生 keypress 冒泡拦截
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

  // 点击外部区域时收起微型菜单
  useEffect(() => {
    if (!menuOpen) return;

    const handleOutsidePointerDown = (event: PointerEvent) => {
      const container = rootRef.current;
      if (!container) return;
      const path = event.composedPath();
      if (!path.includes(container)) {
        setMenuOpen(false);
        setEditing(false);
      }
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown, true);
    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown, true);
    };
  }, [menuOpen]);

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

  return (
    <div
      ref={rootRef}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="fixed right-4 bottom-4 z-[2147483640] flex flex-col items-end select-none"
    >
      {/* 悬停完整意图提示（折叠态或胶囊悬停且菜单未展开时展示） */}
      {hovered && !menuOpen && (
        <div className="pointer-events-none mb-2 max-w-[280px] rounded-xl border border-slate-800/95 bg-slate-950/95 px-3 py-2 text-slate-100 shadow-xl backdrop-blur-md">
          <div className="flex items-center justify-between gap-3 text-xs text-slate-400">
            <span>{statusLabel}</span>
            <span className="tabular-nums">{timeText}</span>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed font-medium break-words text-slate-100">
            {session.intent}
          </p>
          {reason && (
            <p className="mt-1 border-t border-slate-800/80 pt-1 text-xs text-slate-400">
              {reason}
            </p>
          )}
        </div>
      )}

      {/* 微型操作菜单 */}
      {menuOpen && !collapsed && (
        <div className="mb-2 w-[276px] rounded-2xl border border-slate-800 bg-slate-950/95 p-3.5 text-slate-100 shadow-2xl backdrop-blur-xl">
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
            <div className="flex items-center gap-2">
              <span className={`inline-block h-2 w-2 rounded-full ${dotClass}`} />
              <span className="text-xs font-medium text-slate-300">
                {statusLabel}
              </span>
            </div>
            <span className="text-xs font-semibold text-emerald-400 tabular-nums">
              {session.endAt !== undefined ? `剩余 ${timeText}` : `已专注 ${timeText}`}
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
                className="w-full appearance-none rounded-lg border border-emerald-500/70 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditing(false)}
                  className="cursor-pointer rounded-md px-2.5 py-1 text-xs text-slate-400 transition-colors duration-150 hover:bg-slate-900 hover:text-slate-200"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmSwitch()}
                  disabled={!draftIntent.trim() || busy}
                  className="cursor-pointer rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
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
                  className="w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-left text-xs font-medium text-slate-200 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800"
                >
                  切换意图
                </button>
                <button
                  type="button"
                  onClick={() => void handleComplete()}
                  disabled={busy}
                  className="w-full cursor-pointer rounded-lg bg-emerald-500 px-3 py-1.5 text-left text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400"
                >
                  完成任务
                </button>
                <button
                  type="button"
                  onClick={() => void handleCancel()}
                  disabled={busy}
                  className="w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-900 px-3 py-1.5 text-left text-xs font-medium text-slate-400 transition-colors duration-150 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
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
          type="button"
          onClick={() => setCollapsed(false)}
          title={`${session.intent} (${timeText})`}
          aria-label={`展开专注状态条：${session.intent}`}
          className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-slate-700/90 bg-slate-950/85 shadow-lg backdrop-blur-md transition-transform duration-150 hover:scale-105"
        >
          <span className={`inline-block h-2.5 w-2.5 rounded-full ${dotClass}`} />
        </button>
      ) : (
        <div className="flex h-8 items-center rounded-full border border-slate-800/90 bg-slate-950/85 pr-1.5 pl-3 text-slate-100 shadow-lg backdrop-blur-md">
          <button
            type="button"
            onClick={() => {
              setMenuOpen((prev) => !prev);
              setEditing(false);
            }}
            title={session.intent}
            className="flex cursor-pointer items-center gap-2 pr-1.5 text-xs"
          >
            <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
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
            title="折叠为小圆点"
            aria-label="折叠状态条为小圆点"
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
