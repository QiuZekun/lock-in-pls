import type { DetectedPageType } from '../types/messages';
import type { HighRiskSitePolicy, HighRiskSiteRule } from '../types/state';

export { extractPageIntentSuggestion } from './page-title';

/**
 * 清洗域名配置字符串（容错处理带协议、路径或首尾点号的输入）
 */
export function normalizeDomainRule(rawDomain: string): string {
  const trimmed = rawDomain.trim().toLowerCase();
  if (!trimmed) return '';

  let candidate = trimmed;
  if (candidate.includes('://')) {
    try {
      candidate = new URL(candidate).hostname.toLowerCase();
    } catch {
      // keep raw candidate for fallback cleanup
    }
  } else if (candidate.includes('/')) {
    candidate = candidate.split('/')[0] ?? '';
  }

  return candidate.replace(/^\.+|\.+$/g, '');
}

/** 常见追踪参数前缀（小写比对） */
const TRACKING_PARAM_PREFIXES = ['utm_', 'share_', 'spm_'] as const;

/** 常见追踪参数精确键名（小写比对） */
const TRACKING_PARAM_KEYS = new Set<string>([
  'spm',
  'spm_id_from',
  'vd_source',
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'twclid',
  'yclid',
  'ttclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'from',
  'from_source',
  'from_spmid',
  'unique_id',
  'xsec_token',
  'xsec_source',
  'ref',
  'ref_src',
  'ref_url',
  'referrer',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
]);

/** 敏感凭据参数精确键名（小写比对） */
const SENSITIVE_CREDENTIAL_KEYS = new Set<string>([
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'auth_token',
  'csrf_token',
  'security_token',
  'key',
  'api_key',
  'apikey',
  'app_key',
  'appkey',
  'access_key',
  'accesskey',
  'secret_key',
  'secretkey',
  'private_key',
  'secret',
  'client_secret',
  'app_secret',
  'password',
  'passwd',
  'pwd',
  'pass',
  'auth',
  'authorization',
  'session',
  'session_id',
  'sessionid',
  'jsessionid',
  'phpsessid',
  'sid',
  'code',
  'auth_code',
  'verify_code',
  'ticket',
  'jwt',
  'sig',
  'signature',
]);

/**
 * 敏感凭据词根集合：按驼峰或下划线/连字符分词后精确匹配词元
 * （确保 apiKey / access_token / oauth-code 被脱敏，同时绝不误伤 keyword / author）
 */
const SENSITIVE_CREDENTIAL_TOKENS = new Set<string>([
  'token',
  'key',
  'apikey',
  'appkey',
  'accesskey',
  'secretkey',
  'secret',
  'password',
  'passwd',
  'pwd',
  'auth',
  'authorization',
  'session',
  'sessionid',
  'code',
  'ticket',
  'jwt',
  'signature',
]);

/** B 站海外 / 语言重定向首页路径（如 bilibili.com/zh-Hans） */
const BILIBILI_LOCALE_HOME_PATTERN =
  /^\/(zh(-(hans|hant|cn|tw|hk|sg))?|en(-us)?)$/i;

function isTrackingQueryParam(key: string): boolean {
  const lower = key.toLowerCase();
  if (TRACKING_PARAM_KEYS.has(lower)) {
    return true;
  }
  return TRACKING_PARAM_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function splitParamTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveCredentialParam(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_CREDENTIAL_KEYS.has(lower)) {
    return true;
  }
  const tokens = splitParamTokens(key);
  return tokens.some((token) => SENSITIVE_CREDENTIAL_TOKENS.has(token));
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === '/') {
    return '/';
  }
  const trimmed = pathname.replace(/\/+$/g, '');
  return trimmed.length > 0 ? trimmed : '/';
}

function normalizeUrlInternal(
  rawUrl: string,
  stripCredentials: boolean,
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  if (stripCredentials) {
    parsed.username = '';
    parsed.password = '';
  }

  parsed.pathname = normalizePathname(parsed.pathname);

  // 保留 SPA hash 路由（如 #/article/42），剥离纯锚点 hash（如 #section-1、#top、#）
  if (parsed.hash) {
    if (
      (parsed.hash.startsWith('#/') || parsed.hash.startsWith('#!/')) &&
      parsed.hash !== '#/' &&
      parsed.hash !== '#!/'
    ) {
      // 剥离 hash 路由上可能附带的纯追踪或末端斜杠，保持稳定
      const hashBody = parsed.hash.replace(/\/+$/g, '');
      parsed.hash = hashBody;
    } else {
      parsed.hash = '';
    }
  }

  const keptEntries: Array<[string, string]> = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    if (isTrackingQueryParam(key)) {
      continue;
    }
    if (stripCredentials && isSensitiveCredentialParam(key)) {
      continue;
    }
    keptEntries.push([key, value]);
  }

  keptEntries.sort(
    ([k1, v1], [k2, v2]) => k1.localeCompare(k2) || v1.localeCompare(v2),
  );

  const sortedParams = new URLSearchParams();
  for (const [key, value] of keptEntries) {
    sortedParams.append(key, value);
  }

  const nextSearch = sortedParams.toString();
  parsed.search = nextSearch ? `?${nextSearch}` : '';

  return parsed.toString();
}

/**
 * Layer 2｜缓存键 URL 归一化：
 * - 剥离常见追踪参数（utm_*、spm_id_from、vd_source、fbclid、gclid、from、share_*、xsec_token 等）与纯锚点 hash
 * - 保留决定页面内容的关键参数（?v=、?p=、?q=、?keyword=、?search_query=、?wd=、?id= 等）并按 key 稳定排序
 */
export function normalizeUrlForCache(rawUrl: string): string {
  return normalizeUrlInternal(rawUrl, false);
}

/**
 * Layer 3｜送往 LLM 前的 URL 脱敏：
 * - 在归一化基础上额外剥离 URL 用户名密码及敏感凭据参数（token、key、secret、password、auth、session、code、ticket 等）
 */
export function sanitizeUrlForLlm(rawUrl: string): string {
  return normalizeUrlInternal(rawUrl, true);
}

export interface PageClassification {
  pageType: DetectedPageType;
  isHighRisk: boolean;
  matchedDomain?: string;
  /** 是否属于高危站无限滚动信息流（禁止写入永久通过缓存，触发 60s 周期视口重检） */
  isFeed: boolean;
  /** 是否享受 45s 首页/搜索过渡宽限期 */
  isGraceEligible: boolean;
  /** 高危站点或显式沉浸流路径的首页分流策略 */
  homePolicy?: HighRiskSitePolicy;
  /** 是否属于支持首次拦截「刷新首页去搜正事」的可搜索门户首页 */
  isPortalHome: boolean;
}

function isTiktokHostname(hostname: string): boolean {
  return hostname === 'tiktok.com' || hostname.endsWith('.tiktok.com');
}

/**
 * 明确属于纯沉浸刷屏流的子路径或站点（如 youtube.com/shorts、tiktok.com、bilibili.com/v/popular）
 * 强制归类为 immersive_feed（零 45s 宽限期、零原地刷新豁免）
 */
function isExplicitImmersiveFeedUrl(
  hostname: string,
  lowerPath: string,
  matchedDomain?: string,
): boolean {
  if (isTiktokHostname(hostname)) {
    return true;
  }

  const isYoutube =
    matchedDomain === 'youtube.com' ||
    hostname === 'youtube.com' ||
    hostname.endsWith('.youtube.com');
  if (
    isYoutube &&
    (lowerPath === '/shorts' || lowerPath.startsWith('/shorts/'))
  ) {
    return true;
  }

  const isBilibili =
    matchedDomain === 'bilibili.com' ||
    hostname === 'bilibili.com' ||
    hostname.endsWith('.bilibili.com');
  if (
    isBilibili &&
    (lowerPath === '/v/popular' || lowerPath.startsWith('/v/popular/'))
  ) {
    return true;
  }

  return false;
}

/**
 * 登录态下等价于门户主首页的默认重定向信息流入口（如 x.com/home、twitter.com/home、xiaohongshu.com/explore）
 */
function isCanonicalPortalFeedHomePath(
  lowerPath: string,
  matchedDomain: string,
): boolean {
  if (
    (matchedDomain === 'x.com' || matchedDomain === 'twitter.com') &&
    lowerPath === '/home'
  ) {
    return true;
  }
  if (matchedDomain === 'xiaohongshu.com' && lowerPath === '/explore') {
    return true;
  }
  return false;
}

function resolveRuleHomePolicy(
  rule: HighRiskSiteRule,
  matchedDomain: string,
): HighRiskSitePolicy {
  if (
    rule.homePolicy === 'searchable_portal' ||
    rule.homePolicy === 'immersive_feed'
  ) {
    return rule.homePolicy;
  }
  return matchedDomain === 'douyin.com' ? 'immersive_feed' : 'searchable_portal';
}

function findMatchingHighRiskRule(
  hostname: string,
  rules: readonly HighRiskSiteRule[],
): { rule: HighRiskSiteRule; matchedDomain: string } | undefined {
  for (const rule of rules) {
    const cleanDomain = normalizeDomainRule(rule.domain);
    if (!cleanDomain) continue;
    if (hostname === cleanDomain || hostname.endsWith(`.${cleanDomain}`)) {
      return { rule, matchedDomain: cleanDomain };
    }
  }
  return undefined;
}

function isSearchUrl(
  hostname: string,
  lowerPath: string,
  searchParams: URLSearchParams,
  matchedDomain?: string,
): boolean {
  // 1. 搜索专用子域名（如 search.bilibili.com、search.jd.com、s.taobao.com、s.weibo.com、so.m.jd.com）
  if (
    hostname.startsWith('search.') ||
    hostname.startsWith('s.') ||
    hostname.startsWith('so.') ||
    hostname.includes('.search.')
  ) {
    return true;
  }

  // 2. 各站点明确搜索路径（youtube.com/results、x.com/search、xiaohongshu.com/search_result、
  //    zhihu.com/search、douyin.com/search、douyin.com/root/search、taobao/sem/tbsearch 等）
  if (
    lowerPath === '/search' ||
    lowerPath.startsWith('/search/') ||
    lowerPath === '/search_result' ||
    lowerPath.startsWith('/search_result/') ||
    lowerPath === '/results' ||
    lowerPath.startsWith('/results/') ||
    lowerPath.startsWith('/root/search') ||
    lowerPath.endsWith('/tbsearch')
  ) {
    return true;
  }

  // 3. 通用搜索引擎（如 baidu.com/s?wd=...、google.com/search?q=...）
  if (!matchedDomain && lowerPath === '/s') {
    if (
      searchParams.has('wd') ||
      searchParams.has('word') ||
      searchParams.has('q') ||
      searchParams.has('keyword')
    ) {
      return true;
    }
  }

  return false;
}

function isHighRiskHomepagePath(
  lowerPath: string,
  matchedDomain: string,
): boolean {
  if (lowerPath === '/' || lowerPath === '/index.html') {
    return true;
  }

  // B 站海外/简繁重定向首页（如 bilibili.com/zh-Hans、bilibili.com/zh-Hant）
  if (
    matchedDomain === 'bilibili.com' &&
    BILIBILI_LOCALE_HOME_PATTERN.test(lowerPath)
  ) {
    return true;
  }

  return false;
}

function matchesConfiguredFeedPath(
  lowerPath: string,
  feedPaths: readonly string[],
): boolean {
  for (const rawFeedPath of feedPaths) {
    const clean = normalizePathname(
      rawFeedPath.trim().startsWith('/')
        ? rawFeedPath.trim()
        : `/${rawFeedPath.trim()}`,
    ).toLowerCase();

    if (clean === '/') {
      if (lowerPath === '/') {
        return true;
      }
      continue;
    }

    if (lowerPath === clean) {
      return true;
    }

    // B 站热门榜单子路径（如 /v/popular/all、/v/popular/weekly）均属于无限流榜单；
    // 注意小红书 /explore/<noteId> 为具体笔记详情页，因此不对 /explore 做前缀展开。
    if (clean === '/v/popular' && lowerPath.startsWith('/v/popular/')) {
      return true;
    }
  }

  return false;
}

/**
 * Layer 2｜站点与页面类型分类器（纯函数）
 */
export function classifyPage(
  url: string,
  highRiskDomains: readonly HighRiskSiteRule[],
): PageClassification {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return {
      pageType: 'content',
      isHighRisk: false,
      isFeed: false,
      isGraceEligible: false,
      isPortalHome: false,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      pageType: 'content',
      isHighRisk: false,
      isFeed: false,
      isGraceEligible: false,
      isPortalHome: false,
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
  const lowerPath = normalizePathname(parsed.pathname).toLowerCase();
  const matched = findMatchingHighRiskRule(hostname, highRiskDomains);

  if (!matched) {
    const isSearch = isSearchUrl(hostname, lowerPath, parsed.searchParams);
    if (!isSearch && isExplicitImmersiveFeedUrl(hostname, lowerPath)) {
      const isHome = lowerPath === '/' || lowerPath === '/index.html';
      return {
        pageType: isHome ? 'homepage' : 'feed',
        isHighRisk: false,
        isFeed: true,
        isGraceEligible: false,
        homePolicy: 'immersive_feed',
        isPortalHome: false,
      };
    }

    const pageType: DetectedPageType = isSearch ? 'search' : 'content';

    return {
      pageType,
      isHighRisk: false,
      isFeed: false,
      isGraceEligible: false,
      isPortalHome: false,
    };
  }

  const { rule, matchedDomain } = matched;
  const ruleHomePolicy = resolveRuleHomePolicy(rule, matchedDomain);

  // 1. 优先识别高危站点搜索页（含 search.bilibili.com/、s.taobao.com/ 等路径为 '/' 的搜索子域）
  if (isSearchUrl(hostname, lowerPath, parsed.searchParams, matchedDomain)) {
    return {
      pageType: 'search',
      isHighRisk: true,
      matchedDomain,
      isFeed: false,
      isGraceEligible: true,
      homePolicy: ruleHomePolicy,
      isPortalHome: false,
    };
  }

  // 2. 明确属于纯沉浸刷屏的子路径（如 youtube.com/shorts、tiktok.com、bilibili.com/v/popular）
  if (isExplicitImmersiveFeedUrl(hostname, lowerPath, matchedDomain)) {
    const isHome = lowerPath === '/' || lowerPath === '/index.html';
    return {
      pageType: isHome ? 'homepage' : 'feed',
      isHighRisk: true,
      matchedDomain,
      isFeed: true,
      isGraceEligible: false,
      homePolicy: 'immersive_feed',
      isPortalHome: false,
    };
  }

  // 3. 识别高危站点首页（含 B 站海外/简体重定向如 bilibili.com/zh-Hans）
  // 排除明确属于个人空间或单品子域名的非首页入口（如 space.bilibili.com、item.jd.com、item.taobao.com）
  const isContentSubdomain =
    hostname.startsWith('item.') ||
    hostname.startsWith('detail.') ||
    hostname.startsWith('space.');

  if (
    !isContentSubdomain &&
    isHighRiskHomepagePath(lowerPath, matchedDomain)
  ) {
    const isSearchablePortal = ruleHomePolicy === 'searchable_portal';
    return {
      pageType: 'homepage',
      isHighRisk: true,
      matchedDomain,
      isFeed: true,
      isGraceEligible: isSearchablePortal,
      homePolicy: ruleHomePolicy,
      isPortalHome: isSearchablePortal,
    };
  }

  // 4. 识别高危站点配置的信息流路径（如 x.com/home、xiaohongshu.com/explore、zhihu.com/hot、douyin.com/discover）
  if (matchesConfiguredFeedPath(lowerPath, rule.feedPaths)) {
    const isSearchablePortal = ruleHomePolicy === 'searchable_portal';
    const isPortalHome =
      isSearchablePortal &&
      !isContentSubdomain &&
      (lowerPath === '/' ||
        isCanonicalPortalFeedHomePath(lowerPath, matchedDomain));

    return {
      pageType: lowerPath === '/' ? 'homepage' : 'feed',
      isHighRisk: true,
      matchedDomain,
      isFeed: true,
      isGraceEligible: isSearchablePortal,
      homePolicy: ruleHomePolicy,
      isPortalHome,
    };
  }

  // 5. 其余均为具体内容详情页
  return {
    pageType: 'content',
    isHighRisk: true,
    matchedDomain,
    isFeed: false,
    isGraceEligible: false,
    homePolicy: ruleHomePolicy,
    isPortalHome: false,
  };
}
