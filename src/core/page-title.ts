/**
 * 纯本地当前页标题意图建议提取器（零 API 消耗）
 * 对齐 PRD.md 第 3.1 节与 PLAN.md Phase 8.3
 */

const MAX_SUGGESTION_LENGTH = 28;

/** 编程框架或文件名常见后缀（避免将 Vue.js / Next.js 误判为纯域名） */
const CODE_LIKE_DOT_SUFFIXES = new Set<string>([
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'vue',
  'svelte',
  'css',
  'scss',
  'less',
  'html',
  'json',
  'yaml',
  'yml',
  'toml',
  'md',
  'py',
  'rb',
  'php',
  'java',
  'kt',
  'swift',
  'cpp',
  'hpp',
  'wasm',
  'sql',
]);

/** 常见头部未读消息角标前缀（如 "(3) Lecture 5"、"(3)课件"、"（3） 课件"、"（12+）课件"、"(12 条消息) 如何理解..."；仅当角标后仍有有效标题内容时剥离） */
const LEADING_NOTIFICATION_PATTERNS: readonly RegExp[] = [
  /^(?:\(\s*\d{1,3}\+?\s*\)|\uff08\s*\d{1,3}\+?\s*\uff09)\s*(?=.*[\p{L}\p{N}])/u,
  /^[(\uff08]\s*\d+[^)\uff09]{0,20}(?:消息|私信|通知|提醒|未读|unread|notifications?)[^)\uff09]{0,8}[)\uff09]\s*(?=.*[\p{L}\p{N}])/iu,
];

/**
 * 常见网站尾部品牌后缀正则列表（按精确度从长到短排列，最多迭代剥离 3 轮）
 */
const TRAILING_BRAND_SUFFIX_PATTERNS: readonly RegExp[] = [
  // 单字母 X 与 Twitter 严格要求分隔符两侧空白（或位于行首分隔符后），避免误伤 OS/X、Type-X、/x 等正文词
  /(?:^|\s+)[/|｜·—–-]\s+X$/u,
  /(?:^|\s+)[/|｜·—–-]\s+Twitter$/iu,

  // B 站常见复合后缀（如 _哔哩哔哩_bilibili、_番剧_bilibili_哔哩哔哩、- 哔哩哔哩）
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)哔哩哔哩(?:_bilibili)?$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)bilibili$/iu,

  // 主流视频、课程、代码托管、搜索引擎与内容社区后缀
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)YouTube(?:\s+Shorts)?$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)Moodle$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)GitHub$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)Google\s*(?:学术搜索|搜索|Search|Scholar)$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)百度搜索$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)(?:Microsoft\s+Bing|必应)$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)知乎(?:专栏)?$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)小红书$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)Stack\s+Overflow$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)MDN(?:\s+Web\s+Docs)?$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)(?:维基百科(?:，自由的百科全书)?|Wikipedia(?:,\s*the\s+free\s+encyclopedia)?)$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)(?:稀土掘金|掘金)$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)CSDN(?:博客)?$/iu,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)博客园$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)(?:新浪微博|微博)$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+|-)抖音$/u,
  /(?:\s*[_|｜·—–]\s*|(?:^|\s+)[-/]\s+)(?:Reddit|V2EX|Notion)$/iu,
];

function collapseWhitespace(input: string): string {
  return input.replace(/[\s\u00a0\u200b-\u200d\ufeff]+/gu, ' ').trim();
}

function stripLeadingNotificationBadges(title: string): string {
  let current = title;
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    for (const pattern of LEADING_NOTIFICATION_PATTERNS) {
      const next = current.replace(pattern, '').trim();
      if (next !== current) {
        current = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

function stripTrailingBrandSuffixes(title: string): string {
  let current = title;
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const pattern of TRAILING_BRAND_SUFFIX_PATTERNS) {
      const next = current.replace(pattern, '').trim();
      if (next !== current) {
        current = next;
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return current;
}

function isPureUrlOrDomain(text: string): boolean {
  if (/\s/u.test(text)) {
    return false;
  }

  // 1. 完整协议 URL 或浏览器内置 URI（http://、https://、file://、chrome://、about:blank 等）
  if (
    /^[a-z][a-z0-9+.-]*:\/\/\S+$/iu.test(text) ||
    /^(?:about|chrome|edge|brave|arc|vivaldi|file|data|blob|javascript|mailto):\S*$/iu.test(
      text,
    )
  ) {
    return true;
  }

  // 2. localhost / IPv4 / IPv6 地址（含可选端口与路径）
  if (
    /^localhost(?::\d{1,5})?(?:[/?#]\S*)?$/iu.test(text) ||
    /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:[/?#]\S*)?$/u.test(text) ||
    /^\[[0-9a-f:]+\](?::\d{1,5})?(?:[/?#]\S*)?$/iu.test(text)
  ) {
    return true;
  }

  // 3. 带端口、路径、查询参数或 www. 前缀的域名（如 github.com/wxt-dev/wxt、www.youtube.com）
  if (
    /^www\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5})?(?:[/?#]\S*)?$/iu.test(
      text,
    ) ||
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?::\d{1,5}|[/?#]\S*)$/iu.test(
      text,
    )
  ) {
    return true;
  }

  // 4. 裸域名（如 bilibili.com、moodle.hku.hk），排除 Next.js / Vue.js 等两段式技术词
  const bareDomainMatch =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})$/iu.exec(text);
  if (bareDomainMatch) {
    const suffix = (bareDomainMatch[1] ?? '').toLowerCase();
    const dotCount = text.split('.').length - 1;
    if (dotCount >= 2 || !CODE_LIKE_DOT_SUFFIXES.has(suffix)) {
      return true;
    }
  }

  return false;
}

function truncateGracefully(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const maxBodyUnits = Math.max(1, maxLength - 1);
  let slice = '';
  let consumedUnits = 0;

  for (const ch of text) {
    if (consumedUnits + ch.length > maxBodyUnits) {
      break;
    }
    slice += ch;
    consumedUnits += ch.length;
  }

  const remainder = text.slice(slice.length);

  // 若恰好截断在英文/数字词中间且尾部附近有自然空格，优先按词边界优雅收尾
  if (/[A-Za-z0-9]$/u.test(slice) && /^[A-Za-z0-9]/u.test(remainder)) {
    const lastSpaceIdx = slice.lastIndexOf(' ');
    if (lastSpaceIdx >= Math.floor(maxBodyUnits * 0.65)) {
      slice = slice.slice(0, lastSpaceIdx);
    }
  }

  const cleanedSlice = slice.replace(/[\s·|｜/_—–-]+$/u, '');
  const base = cleanedSlice.length >= 2 ? cleanedSlice : slice.trimEnd();
  return `${base}…`;
}

/**
 * 从网页 `document.title` 提取干净简短的当前页意图快选建议：
 * - 剔除常见网站尾部品牌后缀（YouTube / B 站 / Moodle / GitHub / Google / X / 知乎 / 小红书等）与未读角标
 * - 折叠多余空白并优雅截断至 28 字符内
 * - 空标题、纯 URL/域名或过短无意义（< 2 字符）返回 `undefined`
 */
export function extractPageIntentSuggestion(
  rawTitle: string,
): string | undefined {
  if (typeof rawTitle !== 'string') {
    return undefined;
  }

  let cleaned = collapseWhitespace(rawTitle);
  if (!cleaned) {
    return undefined;
  }

  cleaned = stripLeadingNotificationBadges(cleaned);
  cleaned = stripTrailingBrandSuffixes(cleaned);
  cleaned = collapseWhitespace(cleaned);

  if (!cleaned) {
    return undefined;
  }

  if (isPureUrlOrDomain(cleaned)) {
    return undefined;
  }

  // 过滤无任何字母/数字/汉字的纯符号，或长度不足 2 个字符的无意义短串
  if (!/[\p{L}\p{N}]/u.test(cleaned) || Array.from(cleaned).length < 2) {
    return undefined;
  }

  return truncateGracefully(cleaned, MAX_SUGGESTION_LENGTH);
}
