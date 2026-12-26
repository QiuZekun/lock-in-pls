import { useEffect, useRef, useState } from 'react';

export interface SoftNudgeToastProps {
  /** 用于标识同一会话+意图+归一化 URL 的稳定键，避免父组件重渲染重置倒计时 */
  nudgeKey: string;
  intent: string;
  reason: string;
  countdownSec: number;
  /** 当常驻状态条也停靠在右上角时自动下移提醒条，避免遮挡状态条 */
  offsetBelowTopRightPill?: boolean;
  onBackToWork: () => Promise<void>;
  onWhitelist: () => Promise<void>;
  onExpired: () => Promise<void> | void;
  /** 标签页切走不可见时立即取消倒计时并通知外层撤回提醒条（PRD §3.3） */
  onVisibilityHidden?: () => void;
}

const TICK_STEP_MS = 100;
const MAX_SINGLE_TICK_DELTA_MS = 500;

export function SoftNudgeToast({
  nudgeKey,
  intent,
  reason,
  countdownSec,
  offsetBelowTopRightPill = false,
  onBackToWork,
  onWhitelist,
  onExpired,
  onVisibilityHidden,
}: SoftNudgeToastProps) {
  const safeDurationSec =
    Number.isFinite(countdownSec) && countdownSec > 0
      ? Math.round(countdownSec)
      : 30;
  const totalMs = safeDurationSec * 1_000;

  const [remainingMs, setRemainingMs] = useState(totalMs);
  const [busyAction, setBusyAction] = useState<'back' | 'whitelist' | null>(
    null,
  );

  const remainingMsRef = useRef(totalMs);
  const lastTickAtRef = useRef(Date.now());
  const expiredNotifiedRef = useRef(false);
  const busyRef = useRef(false);
  const onExpiredRef = useRef(onExpired);
  const onVisibilityHiddenRef = useRef(onVisibilityHidden);

  onExpiredRef.current = onExpired;
  onVisibilityHiddenRef.current = onVisibilityHidden;
  busyRef.current = busyAction !== null;

  useEffect(() => {
    const nextTotalMs =
      (Number.isFinite(countdownSec) && countdownSec > 0
        ? Math.round(countdownSec)
        : 30) * 1_000;

    remainingMsRef.current = nextTotalMs;
    setRemainingMs(nextTotalMs);
    lastTickAtRef.current = Date.now();
    expiredNotifiedRef.current = false;

    let timer = 0;

    const handleVisibilityChange = () => {
      lastTickAtRef.current = Date.now();
      if (document.visibilityState !== 'visible') {
        // PRD §3.3：切走 Tab 时立即取消倒计时并触发提醒条撤回
        expiredNotifiedRef.current = true;
        if (timer) {
          window.clearInterval(timer);
          timer = 0;
        }
        onVisibilityHiddenRef.current?.();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    timer = window.setInterval(() => {
      const now = Date.now();
      const rawDelta = Math.max(0, now - lastTickAtRef.current);
      lastTickAtRef.current = now;

      // 仅在前台可见且未在执行按钮动作时递减倒计时
      if (
        document.visibilityState !== 'visible' ||
        busyRef.current ||
        expiredNotifiedRef.current
      ) {
        return;
      }

      const delta = Math.min(rawDelta, MAX_SINGLE_TICK_DELTA_MS);
      const nextMs = Math.max(0, remainingMsRef.current - delta);
      remainingMsRef.current = nextMs;
      setRemainingMs(nextMs);

      if (nextMs <= 0 && !expiredNotifiedRef.current) {
        expiredNotifiedRef.current = true;
        void onExpiredRef.current();
      }
    }, TICK_STEP_MS);

    return () => {
      if (timer) {
        window.clearInterval(timer);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [nudgeKey, countdownSec]);

  const handleBackClick = async () => {
    if (busyAction !== null) return;
    setBusyAction('back');
    try {
      await onBackToWork();
    } finally {
      setBusyAction(null);
    }
  };

  const handleWhitelistClick = async () => {
    if (busyAction !== null) return;
    setBusyAction('whitelist');
    try {
      await onWhitelist();
    } finally {
      setBusyAction(null);
    }
  };

  const secondsLeft = Math.max(0, Math.ceil(remainingMs / 1_000));
  const progressPercent =
    totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;

  return (
    <aside
      role="status"
      aria-live="polite"
      aria-label="专注偏离软提醒"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
      className={`lip-surface-toast lip-toast-in pointer-events-auto fixed right-4 ${
        offsetBelowTopRightPill ? 'top-14' : 'top-4'
      } z-[2147483645] w-[340px] max-w-[calc(100vw-32px)] overflow-hidden rounded-2xl text-slate-100 transition-[top] duration-200 select-none motion-reduce:transition-none`}
    >
      <div className="p-3.5">
        {/* 顶部温和琥珀色状态标识 + 实时倒计时 */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="absolute inline-flex h-full w-full rounded-full bg-amber-400/50 motion-safe:animate-ping" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-amber-400" />
            </span>
            <span className="text-xs font-semibold text-amber-300">
              好像有点跑偏了
            </span>
          </div>
          <span
            title="切走标签页将自动撤回提醒，停留倒计时归零后将展开全屏提醒"
            className="rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-300 tabular-nums"
          >
            {secondsLeft}s
          </span>
        </div>

        {/* AI 一句话跑偏理由 */}
        <p className="mt-2 text-sm leading-snug font-medium break-words text-slate-100">
          {reason || '当前页面与本次专注意图关联较弱。'}
        </p>

        {/* 当前专注意图轻提示 */}
        <p title={intent} className="mt-1 truncate text-xs text-slate-400">
          当前意图：{intent}
        </p>

        {/* 快捷操作按钮 */}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void handleBackClick()}
            disabled={busyAction !== null}
            className="cursor-pointer rounded-xl bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 transition-colors duration-150 hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-55"
          >
            {busyAction === 'back' ? '正在回退...' : '回到正事'}
          </button>
          <button
            type="button"
            onClick={() => void handleWhitelistClick()}
            disabled={busyAction !== null}
            className="cursor-pointer rounded-xl border border-white/12 bg-slate-900/90 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors duration-150 hover:border-white/20 hover:bg-slate-800 hover:text-slate-50 disabled:cursor-not-allowed disabled:opacity-55"
          >
            {busyAction === 'whitelist' ? '标记中...' : '这页算正事'}
          </button>
        </div>
      </div>

      {/* 底部平滑倒计时进度条 */}
      <div aria-hidden="true" className="h-1 w-full bg-slate-800/90">
        <div
          style={{ width: `${progressPercent}%` }}
          className="h-full bg-amber-400 transition-[width] duration-100 ease-linear motion-reduce:transition-none"
        />
      </div>
    </aside>
  );
}
