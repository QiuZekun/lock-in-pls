import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShieldTriggerReason } from '../types/messages';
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
  onBackToWork: () => Promise<void>;
  onWhitelist: () => Promise<void>;
  onSnooze: () => Promise<void>;
}

const TRIGGER_LABELS: Record<ShieldTriggerReason, string> = {
  soft_nudge_timeout: '软提醒倒计时已结束，仍停留在偏离页面',
  consecutive_off_track: '连续打开多个偏离当前意图的页面',
  snooze_expired: '暂时放行时间已到，请回到当前任务',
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

export function FullscreenShield({
  intent,
  reason,
  startedAt,
  endAt,
  trigger,
  snoozeSec,
  onBackToWork,
  onWhitelist,
  onSnooze,
}: FullscreenShieldProps) {
  const [now, setNow] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<
    'back' | 'whitelist' | 'snooze' | null
  >(null);

  const primaryBtnRef = useRef<HTMLButtonElement>(null);
  const whitelistBtnRef = useRef<HTMLButtonElement>(null);
  const snoozeBtnRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);

  busyRef.current = busyAction !== null;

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

  // 4. 强制门禁键盘拦截：禁止 Esc 关闭，支持 Enter 触发「回到正事」，拦截宿主网页播放器快捷键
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

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      // 保留浏览器/系统级组合快捷键（如 Cmd+T / Cmd+W / Cmd+L / Option+Shift+L）
      if (hasSystemModifier(event)) {
        event.stopPropagation();
        return;
      }

      if (event.key === 'Escape') {
        blockEvent(event);
        primaryBtnRef.current?.focus();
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

      if (event.key === 'Enter' && !event.isComposing) {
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
        if (isWhitelistFocused) {
          void handleWhitelist();
        } else if (isSnoozeFocused) {
          void handleSnooze();
        } else if (isPrimaryFocused) {
          void handleBackToWork();
        }
        return;
      }

      if (event.key === 'Tab') {
        const focusables = [
          primaryBtnRef.current,
          whitelistBtnRef.current,
          snoozeBtnRef.current,
        ].filter(
          (btn): btn is HTMLButtonElement => btn !== null && !btn.disabled,
        );

        blockEvent(event);
        if (focusables.length === 0) return;

        const currentIdx = focusables.findIndex((btn) => path.includes(btn));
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
  }, [handleBackToWork, handleSnooze, handleWhitelist]);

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
        // 强制门禁：点击背景空白处不关闭，引导焦点回到主按钮
        primaryBtnRef.current?.focus();
      }}
      className="fixed inset-0 z-[2147483647] flex items-center justify-center bg-slate-950/88 p-6 backdrop-blur-xl select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[464px] rounded-3xl border border-slate-800/95 bg-slate-950/96 p-7 text-slate-100 shadow-2xl"
      >
        {/* 触发原因标签 + 本次已专注时长 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-medium text-amber-300">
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
          {reason || '当前页面内容与本次专注意图没有明显关联。'}
        </p>

        {/* 当前专注意图展示卡 */}
        <div className="mt-5 rounded-2xl border border-slate-800/90 bg-slate-900/75 px-4 py-3.5">
          <span className="block text-xs font-medium text-slate-400">
            本次专注意图
          </span>
          <p className="mt-1 text-base leading-snug font-semibold break-words text-emerald-300 select-text">
            {intent}
          </p>
        </div>

        {/* 三个明确行动出口 */}
        <div className="mt-6 space-y-2.5">
          <button
            ref={primaryBtnRef}
            type="button"
            autoFocus
            onClick={() => void handleBackToWork()}
            disabled={busyAction !== null}
            className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-500 px-4 py-3 text-sm font-semibold text-slate-950 transition-colors duration-150 hover:bg-emerald-400 focus:ring-2 focus:ring-emerald-300 focus:ring-offset-2 focus:ring-offset-slate-950 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
          >
            <span>
              {busyAction === 'back' ? '正在回到正事...' : '回到正事'}
            </span>
            {busyAction === null && (
              <kbd className="rounded border border-slate-950/25 bg-slate-950/15 px-1.5 py-0.5 font-sans text-xs font-medium text-slate-900">
                Enter ↵
              </kbd>
            )}
          </button>

          <div className="grid grid-cols-2 gap-2.5">
            <button
              ref={whitelistBtnRef}
              type="button"
              onClick={() => void handleWhitelist()}
              disabled={busyAction !== null}
              className="cursor-pointer rounded-xl border border-slate-800 bg-slate-900/90 px-3.5 py-2.5 text-sm font-medium text-slate-200 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-50 focus:ring-2 focus:ring-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            >
              {busyAction === 'whitelist' ? '标记中...' : '这页算正事'}
            </button>
            <button
              ref={snoozeBtnRef}
              type="button"
              onClick={() => void handleSnooze()}
              disabled={busyAction !== null}
              className="cursor-pointer rounded-xl border border-slate-800 bg-slate-900/90 px-3.5 py-2.5 text-sm font-medium text-slate-400 transition-colors duration-150 hover:border-slate-700 hover:bg-slate-800 hover:text-slate-200 focus:ring-2 focus:ring-slate-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
            >
              {busyAction === 'snooze' ? '处理中...' : snoozeLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
