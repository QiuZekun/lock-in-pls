import type { SessionLog } from '../types/state';

/** 文件名中意图关键词最大字符长度 */
export const MAX_FILENAME_KEYWORD_LENGTH = 30;

/** Windows / macOS / Linux / Obsidian 文件名非法字符与控制字符 */
const ILLEGAL_FILENAME_CHARS_RE = /[/\\:*?"<>|\u0000-\u001f\u007f]+/g;

function resolveLogTimestamp(log: Pick<SessionLog, 'startedAt' | 'endedAt'>): number {
  if (Number.isFinite(log.endedAt)) {
    return log.endedAt;
  }
  if (Number.isFinite(log.startedAt)) {
    return log.startedAt;
  }
  return Date.now();
}

/**
 * 将时间戳格式化为本地日期 `YYYY-MM-DD`
 */
export function formatLocalDate(timestampMs: number): string {
  const date = new Date(timestampMs);
  const yyyy = String(date.getFullYear()).padStart(4, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 将时间戳格式化为本地日期时间 `YYYY-MM-DD HH:mm`
 */
export function formatLocalDateTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  const datePart = formatLocalDate(timestampMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${datePart} ${hh}:${min}`;
}

function normalizeInlineText(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 转义 Markdown 链接标题中的 `[` / `]` 及换行，防止破坏 `[title](url)` 语法
 */
export function escapeMarkdownLinkTitle(rawTitle: string, fallbackUrl: string): string {
  const cleaned = normalizeInlineText(rawTitle) || fallbackUrl;
  return cleaned
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function escapeMarkdownLinkDestination(rawUrl: string): string {
  return rawUrl
    .trim()
    .replace(/\s+/g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/**
 * 严格按 PRD 第 3.4 节生成可直接粘贴至 Obsidian 的干净 Markdown
 */
export function formatSessionLogMarkdown(log: SessionLog): string {
  const timestamp = resolveLogTimestamp(log);
  const dateTime = formatLocalDateTime(timestamp);
  const cleanIntent = normalizeInlineText(log.intent) || '未命名专注';
  const durationMin = Number.isFinite(log.durationMin)
    ? Math.max(0, Math.round(log.durationMin))
    : 1;

  const blocks: string[] = [
    `### ${dateTime} | ${cleanIntent}（${durationMin} 分钟）`,
  ];

  const cleanTakeaway = normalizeInlineText(log.takeaway);
  if (cleanTakeaway.length > 0) {
    blocks.push(`**结论**：${cleanTakeaway}`);
  }

  const validRefs = log.refs
    .map((ref) => ({
      title: ref.title,
      url: ref.url.trim(),
    }))
    .filter((ref) => ref.url.length > 0);

  if (validRefs.length > 0) {
    const refLines = validRefs.map((ref) => {
      const safeUrl = escapeMarkdownLinkDestination(ref.url);
      const safeTitle = escapeMarkdownLinkTitle(ref.title, ref.url);
      return `- [${safeTitle}](${safeUrl})`;
    });
    blocks.push(['**参考链接**：', ...refLines].join('\n'));
  }

  return blocks.join('\n\n');
}

/**
 * 生成 `YYYY-MM-DD-意图关键词.md`，清洗非法字符并限制关键词最多 30 个字符
 */
export function buildMarkdownFilename(log: SessionLog): string {
  const datePart = formatLocalDate(resolveLogTimestamp(log));

  const cleanedKeyword = log.intent
    .replace(ILLEGAL_FILENAME_CHARS_RE, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');

  const truncatedKeyword = Array.from(cleanedKeyword)
    .slice(0, MAX_FILENAME_KEYWORD_LENGTH)
    .join('')
    .replace(/[-.]+$/g, '');

  const finalKeyword = truncatedKeyword || '专注记录';
  return `${datePart}-${finalKeyword}.md`;
}

/**
 * 复制 Markdown 到系统剪贴板：
 * 优先调用 navigator.clipboard.writeText，失败或受限时自动回退隐藏 textarea + execCommand('copy')
 */
export async function copyMarkdownToClipboard(markdown: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(markdown);
      return true;
    } catch {
      // Fall through to execCommand fallback for Shadow DOM / unfocused document contexts
    }
  }

  if (
    typeof document === 'undefined' ||
    typeof document.createElement !== 'function'
  ) {
    return false;
  }

  const hostParent = document.body ?? document.documentElement;
  if (!hostParent) {
    return false;
  }

  type FocusableNode = {
    focus: (options?: FocusOptions) => void;
    shadowRoot?: { activeElement: Element | null } | null;
  };

  const isFocusableNode = (node: unknown): node is FocusableNode =>
    typeof node === 'object' &&
    node !== null &&
    typeof (node as { focus?: unknown }).focus === 'function';

  let currentActive: unknown = document.activeElement;
  let previousActive: FocusableNode | null = isFocusableNode(currentActive)
    ? currentActive
    : null;

  while (
    typeof currentActive === 'object' &&
    currentActive !== null &&
    'shadowRoot' in currentActive
  ) {
    const innerActive = (
      currentActive as { shadowRoot?: { activeElement?: unknown } | null }
    ).shadowRoot?.activeElement;
    if (!innerActive) break;
    currentActive = innerActive;
    if (isFocusableNode(innerActive)) {
      previousActive = innerActive;
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = markdown;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  hostParent.appendChild(textarea);

  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return typeof document.execCommand === 'function'
      ? Boolean(document.execCommand('copy'))
      : false;
  } catch {
    return false;
  } finally {
    textarea.remove();
    try {
      previousActive?.focus({ preventScroll: true });
    } catch {
      // Ignore focus restoration errors
    }
  }
}

/**
 * 使用 Blob('text/markdown;charset=utf-8') 触发 .md 文件下载并及时释放 Object URL
 */
export function downloadMarkdownFile(markdown: string, filename: string): void {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return;
  }

  const hostParent = document.body ?? document.documentElement;
  if (!hostParent) {
    return;
  }

  const safeFilename = filename.trim().endsWith('.md')
    ? filename.trim()
    : `${filename.trim() || 'session-note'}.md`;

  const blob = new Blob([markdown], {
    type: 'text/markdown;charset=utf-8',
  });
  const objectUrl = URL.createObjectURL(blob);

  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = safeFilename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';

  hostParent.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    }, 0);
  }
}
