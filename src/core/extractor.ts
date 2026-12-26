/**
 * 正文最小必要文本提取器与视口可见文本提取器
 * 严格遵循「隐私最小化（300-500字）」与「只读不修改宿主 DOM」原则
 */

export const DEFAULT_SNIPPET_MAX_CHARS = 480;

const EXCLUDED_TAGS = new Set<string>([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'CANVAS',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'NAV',
  'FOOTER',
  'ASIDE',
  'LOCK-IN-PLS-UI',
  'YTD-GUIDE-RENDERER',
  'YTD-MINI-GUIDE-RENDERER',
  'YTD-MASTHEAD',
  'TP-YT-APP-DRAWER',
]);

const EXCLUDED_ROLES = new Set<string>([
  'navigation',
  'contentinfo',
  'complementary',
]);

const EXCLUDED_IDS = new Set<string>([
  'related',
  'reco_list',
  'right-container-inner',
  'guide',
  'guide-content',
  'masthead',
  'masthead-container',
]);

const EXCLUDED_CLASSES = [
  'recommend-list-v1',
  'rec-list',
  'right-container',
] as const;

const BLOCK_TAGS = new Set<string>([
  'ADDRESS',
  'ARTICLE',
  'BLOCKQUOTE',
  'BR',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TD',
  'TH',
  'TR',
  'UL',
]);

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

export function normalizeSnippetWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function truncateSnippet(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const normalized = normalizeSnippetWhitespace(text);
  if (!normalized) return '';

  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxChars) {
    return normalized;
  }
  return codePoints.slice(0, maxChars).join('').trimEnd();
}

function isNoiseOrExtensionElement(el: Element): boolean {
  const tagName = el.tagName?.toUpperCase() ?? '';
  if (EXCLUDED_TAGS.has(tagName)) {
    return true;
  }

  if (
    el.hasAttribute('hidden') ||
    el.hasAttribute('data-lock-in-pls-root') ||
    el.getAttribute('aria-hidden') === 'true'
  ) {
    return true;
  }

  const role = el.getAttribute('role')?.toLowerCase();
  if (role && EXCLUDED_ROLES.has(role)) {
    return true;
  }

  const id = el.id?.toLowerCase();
  if (id && EXCLUDED_IDS.has(id)) {
    return true;
  }

  if (el.getAttribute('data-testid') === 'sidebarColumn') {
    return true;
  }

  const classList = el.classList;
  if (classList) {
    for (const cls of EXCLUDED_CLASSES) {
      if (classList.contains(cls)) {
        return true;
      }
    }
  }

  return false;
}

function isElementVisuallyHidden(
  el: Element,
  win: Window | null | undefined,
): boolean {
  const htmlEl = el as HTMLElement;
  const inlineStyle = htmlEl.style;
  if (inlineStyle) {
    if (
      inlineStyle.display === 'none' ||
      inlineStyle.visibility === 'hidden' ||
      inlineStyle.visibility === 'collapse' ||
      inlineStyle.opacity === '0'
    ) {
      return true;
    }
  }

  if (win && typeof win.getComputedStyle === 'function') {
    try {
      const computed = win.getComputedStyle(el);
      if (
        computed.display === 'none' ||
        computed.visibility === 'hidden' ||
        computed.visibility === 'collapse' ||
        computed.opacity === '0'
      ) {
        return true;
      }
    } catch {
      // Ignore synthetic/detached DOM nodes in non-browser environments
    }
  }

  return false;
}

function collectCleanTextFromNode(
  root: Node,
  win: Window | null | undefined,
  maxBufferChars: number,
): string {
  const chunks: string[] = [];
  let accumulatedChars = 0;

  const visit = (node: Node): void => {
    if (accumulatedChars >= maxBufferChars) {
      return;
    }

    if (node.nodeType === TEXT_NODE) {
      const text = normalizeSnippetWhitespace(node.nodeValue ?? '');
      if (text) {
        chunks.push(text);
        accumulatedChars += text.length + 1;
      }
      return;
    }

    if (node.nodeType !== ELEMENT_NODE) {
      return;
    }

    const el = node as Element;
    if (isNoiseOrExtensionElement(el) || isElementVisuallyHidden(el, win)) {
      return;
    }

    const tagName = el.tagName?.toUpperCase() ?? '';
    const isBlock = BLOCK_TAGS.has(tagName);
    if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== ' ') {
      chunks.push(' ');
    }

    const children = el.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child) {
        visit(child);
      }
      if (accumulatedChars >= maxBufferChars) {
        break;
      }
    }

    if (isBlock && chunks.length > 0 && chunks[chunks.length - 1] !== ' ') {
      chunks.push(' ');
    }
  };

  visit(root);
  return normalizeSnippetWhitespace(chunks.join(' '));
}

function pickUniqueElements(doc: Document, selectors: readonly string[]): Element[] {
  const picked: Element[] = [];

  for (const selector of selectors) {
    let found: NodeListOf<Element>;
    try {
      found = doc.querySelectorAll(selector);
    } catch {
      continue;
    }

    for (let i = 0; i < found.length; i += 1) {
      const candidate = found[i];
      if (!candidate) continue;

      // 跳过已被外层节点覆盖或覆盖已有子节点的重复引用
      const overlaps = picked.some(
        (existing) =>
          existing === candidate ||
          existing.contains(candidate) ||
          candidate.contains(existing),
      );
      if (!overlaps) {
        picked.push(candidate);
      }
    }
  }

  return picked;
}

function extractBySelectors(
  doc: Document,
  win: Window | null | undefined,
  selectorGroups: ReadonlyArray<readonly string[]>,
  maxChars: number,
): string {
  const parts: string[] = [];
  const visitedElements: Element[] = [];
  const maxBuffer = Math.max(600, maxChars * 2);

  for (const group of selectorGroups) {
    const matches = pickUniqueElements(doc, group);
    let groupCollected = false;

    for (const el of matches) {
      if (
        visitedElements.some(
          (prev) => prev === el || prev.contains(el) || el.contains(prev),
        )
      ) {
        continue;
      }

      const text = collectCleanTextFromNode(el, win, maxBuffer);
      if (text) {
        parts.push(text);
        visitedElements.push(el);
        groupCollected = true;
        break;
      }
    }

    if (groupCollected && parts.join(' | ').length >= maxChars) {
      break;
    }
  }

  return truncateSnippet(parts.join(' | '), maxChars);
}

const YOUTUBE_SHORTS_TITLE_SELECTORS = [
  'yt-shorts-video-title-view-model',
  '#overlay h2',
  'reel-player-header-renderer h2',
  '[class*="ReelPlayerHeader"]',
  'h2.title',
  'h2',
] as const;

const YOUTUBE_SHORTS_AUTHOR_SELECTORS = [
  'ytd-channel-name',
  '#channel-name',
  'yt-reel-channel-bar-view-model',
] as const;

const YOUTUBE_SHORTS_DESC_SELECTORS = [
  '#description-inline-expander',
  '#description-inner',
  '#description',
  'ytd-text-inline-expander',
  '#metapanel',
  'yt-reel-metapanel-view-model',
] as const;

export function isYoutubeShortsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
    return (
      (host === 'youtube.com' || host.endsWith('.youtube.com')) &&
      parsed.pathname.toLowerCase().startsWith('/shorts')
    );
  } catch {
    return false;
  }
}

function queryWithinElement(
  root: Element,
  doc: Document,
  selector: string,
): Element[] {
  if (typeof root.querySelectorAll === 'function') {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  }
  try {
    return Array.from(doc.querySelectorAll(selector)).filter(
      (node) => node !== root && root.contains(node),
    );
  } catch {
    return [];
  }
}

function pickUniqueWithinElement(
  root: Element,
  doc: Document,
  selectors: readonly string[],
): Element[] {
  const picked: Element[] = [];

  for (const selector of selectors) {
    const found = queryWithinElement(root, doc, selector);
    for (const candidate of found) {
      const overlaps = picked.some(
        (existing) =>
          existing === candidate ||
          existing.contains(candidate) ||
          candidate.contains(existing),
      );
      if (!overlaps) {
        picked.push(candidate);
      }
    }
  }

  return picked;
}

function extractBySelectorsWithin(
  root: Element,
  doc: Document,
  win: Window | null | undefined,
  selectorGroups: ReadonlyArray<readonly string[]>,
  maxChars: number,
): string {
  const parts: string[] = [];
  const visitedElements: Element[] = [];
  const maxBuffer = Math.max(600, maxChars * 2);

  for (const group of selectorGroups) {
    const matches = pickUniqueWithinElement(root, doc, group);
    let groupCollected = false;

    for (const el of matches) {
      if (
        visitedElements.some(
          (prev) => prev === el || prev.contains(el) || el.contains(prev),
        )
      ) {
        continue;
      }

      const text = collectCleanTextFromNode(el, win, maxBuffer);
      if (text) {
        parts.push(text);
        visitedElements.push(el);
        groupCollected = true;
        break;
      }
    }

    if (groupCollected && parts.join(' | ').length >= maxChars) {
      break;
    }
  }

  return truncateSnippet(parts.join(' | '), maxChars);
}

function resolveActiveYoutubeShortsRenderer(
  doc: Document,
  win: Window | null | undefined,
): Element | null {
  try {
    const activeReels = Array.from(
      doc.querySelectorAll('ytd-reel-video-renderer[is-active]'),
    );
    for (const reel of activeReels) {
      if (!isElementVisuallyHidden(reel, win)) {
        return reel;
      }
    }
    if (activeReels[0]) {
      return activeReels[0];
    }
  } catch {
    // Ignore selector error
  }

  let allReels: Element[] = [];
  try {
    allReels = Array.from(
      doc.querySelectorAll('ytd-reel-video-renderer'),
    ).filter((reel) => !isElementVisuallyHidden(reel, win));
  } catch {
    return null;
  }

  if (allReels.length === 0) {
    return null;
  }
  if (allReels.length === 1) {
    return allReels[0] ?? null;
  }

  const innerHeight =
    win && win.innerHeight > 0
      ? win.innerHeight
      : doc.documentElement?.clientHeight || 0;

  if (innerHeight > 0) {
    const viewportMid = innerHeight / 2;
    let bestInViewport: Element | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const reel of allReels) {
      if (typeof reel.getBoundingClientRect !== 'function') {
        continue;
      }
      const rect = reel.getBoundingClientRect();
      const intersects =
        rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight;
      if (!intersects) {
        continue;
      }
      const mid = (rect.top + rect.bottom) / 2;
      const dist = Math.abs(mid - viewportMid);
      if (dist < bestDistance) {
        bestDistance = dist;
        bestInViewport = reel;
      }
    }

    if (bestInViewport) {
      return bestInViewport;
    }
  }

  return allReels[0] ?? null;
}

/**
 * 提取当前活跃 YouTube Shorts 视频标题（供 SPA 上下滑切换防抖与标题兜底复用）
 */
export function extractYoutubeShortsActiveTitle(
  doc: Document,
  win?: Window | null,
): string {
  const effectiveWin = win ?? doc.defaultView;
  const activeReel = resolveActiveYoutubeShortsRenderer(doc, effectiveWin);
  if (!activeReel) {
    return '';
  }
  return extractBySelectorsWithin(
    activeReel,
    doc,
    effectiveWin,
    [YOUTUBE_SHORTS_TITLE_SELECTORS],
    160,
  );
}

function extractYoutubeShortsSnippet(
  doc: Document,
  win: Window | null | undefined,
  maxChars: number,
): string {
  const activeReel = resolveActiveYoutubeShortsRenderer(doc, win);
  if (activeReel) {
    const structured = extractBySelectorsWithin(
      activeReel,
      doc,
      win,
      [
        YOUTUBE_SHORTS_TITLE_SELECTORS,
        YOUTUBE_SHORTS_AUTHOR_SELECTORS,
        YOUTUBE_SHORTS_DESC_SELECTORS,
      ],
      maxChars,
    );
    if (structured.length > 0) {
      return structured;
    }

    const fallbackReelText = collectCleanTextFromNode(
      activeReel,
      win,
      Math.max(600, maxChars * 2),
    );
    if (fallbackReelText.length > 0) {
      return truncateSnippet(fallbackReelText, maxChars);
    }
  }

  // 若 ytd-reel-video-renderer 尚未挂载，仅尝试 Shorts 容器内部，绝不回退抓取外层左侧订阅栏
  const shortsContainer =
    doc.querySelector('ytd-shorts') ?? doc.querySelector('#shorts-container');
  if (
    shortsContainer &&
    !isNoiseOrExtensionElement(shortsContainer) &&
    !isElementVisuallyHidden(shortsContainer, win)
  ) {
    const shellText = collectCleanTextFromNode(
      shortsContainer,
      win,
      Math.max(600, maxChars * 2),
    );
    return truncateSnippet(shellText, maxChars);
  }

  return '';
}

function extractTargetedSiteSnippet(
  doc: Document,
  win: Window | null | undefined,
  rawUrl: string,
  maxChars: number,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
  const path = parsed.pathname;

  // 1. B 站视频页（bilibili.com/video/ 或 /bangumi/play/）：跳过右侧娱乐推荐列表
  if (
    (host === 'bilibili.com' || host.endsWith('.bilibili.com')) &&
    (path.startsWith('/video/') || path.startsWith('/bangumi/play/'))
  ) {
    const snippet = extractBySelectors(
      doc,
      win,
      [
        ['h1.video-title', '.video-info-title h1', '#viewbox_report h1'],
        [
          '.video-desc-container',
          '#v_desc',
          '.basic-desc-info',
          '.desc-info-text',
        ],
        ['.tag-panel', '#v_tag', '.video-tag-container'],
      ],
      maxChars,
    );
    if (snippet.length > 0) {
      return snippet;
    }
  }

  // 2. YouTube Shorts 短视频流（youtube.com/shorts）：精准提取当前活跃 Shorts 节点，绝不回退抓取左侧订阅栏
  if (
    (host === 'youtube.com' || host.endsWith('.youtube.com')) &&
    path.toLowerCase().startsWith('/shorts')
  ) {
    return extractYoutubeShortsSnippet(doc, win, maxChars);
  }

  // 3. YouTube 常规视频页（youtube.com/watch）：跳过 #related 右侧推荐栏与 #guide 左侧订阅栏
  if (
    (host === 'youtube.com' || host.endsWith('.youtube.com')) &&
    path.startsWith('/watch')
  ) {
    const snippet = extractBySelectors(
      doc,
      win,
      [
        [
          'ytd-watch-metadata h1',
          '#title h1',
          'h1.ytd-watch-metadata',
          'h1.title',
        ],
        ['ytd-watch-metadata #channel-name', '#owner #channel-name'],
        [
          '#description-inline-expander',
          '#description-inner',
          '#description',
          'ytd-text-inline-expander',
        ],
      ],
      maxChars,
    );
    if (snippet.length > 0) {
      return snippet;
    }
  }

  // 3. X / Twitter 帖子详情页（/status/）：优先提取主推文正文
  if (
    (host === 'x.com' ||
      host.endsWith('.x.com') ||
      host === 'twitter.com' ||
      host.endsWith('.twitter.com')) &&
    /\/status\/\d+/.test(path)
  ) {
    const tweets = pickUniqueElements(doc, [
      'article[data-testid="tweet"] [data-testid="tweetText"]',
      'article[data-testid="tweet"]',
    ]);
    const texts: string[] = [];
    let count = 0;

    for (const el of tweets) {
      const text = collectCleanTextFromNode(el, win, maxChars * 2);
      if (text) {
        texts.push(text);
        count += text.length;
        if (count >= maxChars) break;
      }
    }

    if (texts.length > 0) {
      return truncateSnippet(texts.join(' | '), maxChars);
    }
  }

  // 4. 小红书笔记详情页：优先提取笔记标题与正文描述
  if (
    (host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com')) &&
    (path.startsWith('/explore/') || path.startsWith('/discovery/item/'))
  ) {
    const snippet = extractBySelectors(
      doc,
      win,
      [
        ['#detail-title', '.note-content .title'],
        ['#detail-desc', '.note-content .desc', '.note-content'],
      ],
      maxChars,
    );
    if (snippet.length > 0) {
      return snippet;
    }
  }

  return null;
}

function extractMetaDescription(doc: Document, maxChars: number): string {
  const selectors = [
    'meta[name="description"]',
    'meta[property="og:description"]',
  ];
  for (const selector of selectors) {
    const meta = doc.querySelector(selector);
    const content = meta?.getAttribute('content');
    if (content && content.trim()) {
      return truncateSnippet(content, maxChars);
    }
  }
  return '';
}

/**
 * 常规内容页最小正文提取（默认截断至 480 字，落在 300-500 字区间）
 */
export function extractPageSnippet(
  doc: Document,
  url: string,
  maxChars: number = DEFAULT_SNIPPET_MAX_CHARS,
): string {
  if (maxChars <= 0) return '';

  const win = doc.defaultView;

  // 1. 优先尝试高频混合站点定向抽取（避开侧边推荐栏与订阅栏噪声）
  const targeted = extractTargetedSiteSnippet(doc, win, url, maxChars);
  if (targeted !== null) {
    return targeted;
  }

  // 2. 通用语义主容器优先：article -> main -> [role="main"] -> body
  const maxBuffer = Math.max(800, maxChars * 3);
  const semanticCandidates = [
    doc.querySelector('article'),
    doc.querySelector('main'),
    doc.querySelector('[role="main"]'),
  ];

  for (const container of semanticCandidates) {
    if (!container) continue;
    if (
      isNoiseOrExtensionElement(container) ||
      isElementVisuallyHidden(container, win)
    ) {
      continue;
    }
    const text = collectCleanTextFromNode(container, win, maxBuffer);
    if (text.length >= 30) {
      return truncateSnippet(text, maxChars);
    }
  }

  const fallbackRoot = doc.body ?? doc.documentElement;
  if (fallbackRoot) {
    const bodyText = collectCleanTextFromNode(fallbackRoot, win, maxBuffer);
    if (bodyText.length > 0) {
      return truncateSnippet(bodyText, maxChars);
    }
  }

  return extractMetaDescription(doc, maxChars);
}

interface ViewportTextChunk {
  text: string;
  top: number;
  left: number;
  seq: number;
}

function isFixedTopNavbar(
  el: Element,
  rect: DOMRect,
  win: Window,
): boolean {
  if (rect.top > 8 || rect.height <= 0 || rect.height > 96) {
    return false;
  }
  if (typeof win.getComputedStyle !== 'function') {
    return false;
  }
  try {
    const pos = win.getComputedStyle(el).position;
    if (pos === 'fixed' || pos === 'sticky') {
      const tag = el.tagName?.toUpperCase() ?? '';
      if (tag === 'HEADER' || el.getAttribute('role') === 'banner') {
        return true;
      }
    }
  } catch {
    // Ignore getComputedStyle errors
  }
  return false;
}

/**
 * 信息流 60s 滚动重检专用：仅采样当前浏览器视口（rect.bottom > 0 && rect.top < innerHeight）
 * 内可见的主体文本块，按从上到下视觉顺序拼接 300-500 字
 */
export function extractViewportSnippet(
  doc: Document,
  win: Window,
  maxChars: number = DEFAULT_SNIPPET_MAX_CHARS,
): string {
  if (maxChars <= 0) return '';

  const winHref = win?.location?.href ?? '';
  if (winHref && isYoutubeShortsUrl(winHref)) {
    const shortsSnippet = extractYoutubeShortsSnippet(doc, win, maxChars);
    if (shortsSnippet.length > 0) {
      return shortsSnippet;
    }
  }

  const root = doc.body ?? doc.documentElement;
  if (!root) return '';

  const innerHeight =
    win.innerHeight > 0
      ? win.innerHeight
      : doc.documentElement?.clientHeight || 800;
  const innerWidth =
    win.innerWidth > 0
      ? win.innerWidth
      : doc.documentElement?.clientWidth || 1280;

  const chunks: ViewportTextChunk[] = [];
  const rectCache = new Map<Element, DOMRect | null>();
  let seq = 0;

  const getCachedRect = (el: Element): DOMRect | null => {
    if (rectCache.has(el)) {
      return rectCache.get(el) ?? null;
    }
    if (typeof el.getBoundingClientRect !== 'function') {
      rectCache.set(el, null);
      return null;
    }
    const rect = el.getBoundingClientRect();
    rectCache.set(el, rect);
    return rect;
  };

  const visit = (node: Node): void => {
    if (node.nodeType === TEXT_NODE) {
      const text = normalizeSnippetWhitespace(node.nodeValue ?? '');
      if (!text) return;

      const parent = node.parentElement;
      if (!parent) return;

      const rect = getCachedRect(parent);
      if (!rect) return;

      const hasPositiveArea =
        (rect.height > 0 || rect.bottom > rect.top) &&
        (rect.width > 0 || rect.right > rect.left);
      if (!hasPositiveArea) return;

      // 核心视口判定：落在垂直与水平可视窗口内
      const inVerticalViewport = rect.bottom > 0 && rect.top < innerHeight;
      const inHorizontalViewport =
        innerWidth <= 0 || (rect.right > 0 && rect.left < innerWidth);

      if (inVerticalViewport && inHorizontalViewport) {
        chunks.push({
          text,
          top: rect.top,
          left: rect.left,
          seq,
        });
        seq += 1;
      }
      return;
    }

    if (node.nodeType !== ELEMENT_NODE) {
      return;
    }

    const el = node as Element;
    if (isNoiseOrExtensionElement(el) || isElementVisuallyHidden(el, win)) {
      return;
    }

    const rect = getCachedRect(el);
    if (rect && isFixedTopNavbar(el, rect, win)) {
      return;
    }

    const children = el.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child) {
        visit(child);
      }
    }
  };

  visit(root);

  if (chunks.length === 0) {
    return '';
  }

  chunks.sort(
    (a, b) =>
      Math.round(a.top) - Math.round(b.top) ||
      Math.round(a.left) - Math.round(b.left) ||
      a.seq - b.seq,
  );

  const combined: string[] = [];
  let totalChars = 0;
  const targetCap = Math.max(maxChars * 2, 600);

  for (const item of chunks) {
    if (
      combined.length === 0 ||
      combined[combined.length - 1] !== item.text
    ) {
      combined.push(item.text);
      totalChars += item.text.length + 1;
      if (totalChars >= targetCap) {
        break;
      }
    }
  }

  return truncateSnippet(combined.join(' '), maxChars);
}
