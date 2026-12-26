import type { SessionState } from '../types/state';

/**
 * 计时格式化、会话统计与意图标签合并工具函数
 */

function formatSecondsAsClock(totalSeconds: number): string {
  const safeSeconds = Math.max(0, totalSeconds);
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');

  if (hours > 0) {
    const hh = String(hours).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/** 格式化已专注正计时（向下取整秒） */
export function formatElapsedMs(ms: number): string {
  return formatSecondsAsClock(Math.max(0, Math.floor(ms / 1000)));
}

/** 格式化剩余倒计时（向上取整秒，避免刚开启时跳少 1 秒或最后 1 秒提前显示 00:00） */
export function formatRemainingMs(ms: number): string {
  return formatSecondsAsClock(Math.max(0, Math.ceil(ms / 1000)));
}

/** 合并并去重最近历史意图与预设高频意图（保持 recent 优先顺序） */
export function mergeIntentSuggestions(
  recentIntents: readonly string[],
  presetIntents: readonly string[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const raw of [...recentIntents, ...presetIntents]) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
}

/** 根据 settings.preferences.snoozeSec 动态格式化「再看 X 分钟/秒」按钮文案 */
export function formatSnoozeButtonLabel(snoozeSec: number): string {
  const safeSec =
    Number.isFinite(snoozeSec) && snoozeSec > 0 ? Math.round(snoozeSec) : 120;

  if (safeSec < 60) {
    return `再看 ${safeSec} 秒`;
  }

  if (safeSec % 60 === 0) {
    return `再看 ${safeSec / 60} 分钟`;
  }

  const mins = Math.floor(safeSec / 60);
  const secs = safeSec % 60;
  return `再看 ${mins} 分 ${secs} 秒`;
}

/** 统计当前专注会话已放行的去重页面数（缓存非跑偏页 + 白名单 + 正事参考链接） */
export function countAllowedPages(session: SessionState): number {
  const urls = new Set<string>();
  for (const [url, verdict] of Object.entries(session.passedUrlCache)) {
    if (verdict.status !== 'off_track') {
      urls.add(url);
    }
  }
  for (const url of session.whitelistUrls) {
    urls.add(url);
  }
  for (const ref of session.onTrackRefs) {
    urls.add(ref.url);
  }
  return urls.size;
}

/**
 * 计算专注会话的有效专注分钟数（至少 1 分钟；若为限时会话且已超期，按实际倒计时上限封顶）
 */
export function computeSessionDurationMin(
  session: Pick<SessionState, 'startedAt' | 'endAt'>,
  now: number = Date.now(),
): number {
  const safeNow = Math.max(now, session.startedAt);
  const effectiveEndAt =
    session.endAt !== undefined
      ? Math.min(safeNow, Math.max(session.startedAt, session.endAt))
      : safeNow;
  return Math.max(1, Math.round((effectiveEndAt - session.startedAt) / 60_000));
}

/**
 * 校验并解析限定区间内的正整数分钟输入（如专注 1–480 分钟、休闲 1–720 分钟）
 */
export function parseBoundedMinutes(
  raw: string,
  min: number,
  max: number,
): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

/**
 * 判断键盘事件是否命中默认全局专注快捷键 Option+Shift+L / Alt+Shift+L（通过物理按键码 KeyL 规避 macOS Option 组合字符 Ò）
 */
export function isToggleFocusShortcut(
  event: Pick<
    KeyboardEvent,
    'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'code'
  >,
): boolean {
  return (
    !event.metaKey &&
    !event.ctrlKey &&
    event.altKey &&
    event.shiftKey &&
    event.code === 'KeyL'
  );
}
