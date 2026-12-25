/**
 * 计时格式化与意图标签合并工具函数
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
