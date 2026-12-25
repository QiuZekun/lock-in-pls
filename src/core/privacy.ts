import { DEFAULT_PRIVACY_RULES } from '../constants/defaults';

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4Octets(
  hostname: string,
): [number, number, number, number] | null {
  const match = IPV4_PATTERN.exec(hostname);
  if (!match) return null;

  const o1 = Number(match[1]);
  const o2 = Number(match[2]);
  const o3 = Number(match[3]);
  const o4 = Number(match[4]);

  if (
    o1 > 255 ||
    o2 > 255 ||
    o3 > 255 ||
    o4 > 255 ||
    !Number.isInteger(o1) ||
    !Number.isInteger(o2) ||
    !Number.isInteger(o3) ||
    !Number.isInteger(o4)
  ) {
    return null;
  }

  return [o1, o2, o3, o4];
}

function isPrivateOrLocalIpv4(hostname: string): boolean {
  const octets = parseIpv4Octets(hostname);
  if (!octets) return false;

  const [o1, o2] = octets;

  // 127.0.0.0/8 loopback & 0.0.0.0/8 local
  if (o1 === 127 || o1 === 0) {
    return true;
  }

  // Builtin private IPv4 prefixes (192.168.*, 10.*)
  for (const prefix of DEFAULT_PRIVACY_RULES.privateIpv4Prefixes) {
    if (hostname.startsWith(prefix)) {
      return true;
    }
  }

  // 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) {
    return true;
  }

  // 169.254.0.0/16 link-local
  if (o1 === 169 && o2 === 254) {
    return true;
  }

  return false;
}

function isPrivateOrLocalIpv6(unbracketedHost: string): boolean {
  if (!unbracketedHost.includes(':')) return false;

  const lower = unbracketedHost.toLowerCase();
  if (
    lower === '::1' ||
    lower === '::' ||
    lower === '0:0:0:0:0:0:0:1' ||
    lower === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }

  // fe80::/10 link-local or fc00::/7 Unique Local Address (fc.. / fd..)
  if (lower.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(lower)) {
    return true;
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length);
    if (tail.includes('.')) {
      return isPrivateOrLocalIpv4(tail);
    }
    // WHATWG URL normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1
    const hexParts = tail.split(':');
    if (hexParts.length === 2 && hexParts[0] && hexParts[1]) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (
        Number.isInteger(hi) &&
        Number.isInteger(lo) &&
        hi >= 0 &&
        hi <= 0xffff &&
        lo >= 0 &&
        lo <= 0xffff
      ) {
        const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrLocalIpv4(dotted);
      }
    }
  }

  return false;
}

function matchesDomainBoundary(hostname: string, targetDomain: string): boolean {
  const clean = targetDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!clean) return false;
  return hostname === clean || hostname.endsWith(`.${clean}`);
}

function extractSpaHashPath(hash: string): string {
  if (hash.startsWith('#/')) {
    return hash.slice(1).toLowerCase();
  }
  if (hash.startsWith('#!/')) {
    return hash.slice(2).toLowerCase();
  }
  return '';
}

function matchesCustomPrivacyRule(
  rawRule: string,
  hostname: string,
  lowerPathname: string,
  lowerPathAndSearch: string,
  spaHashPath: string,
): boolean {
  const trimmed = rawRule.trim().toLowerCase();
  if (!trimmed) return false;

  // 1. 以 '/' 开头：按路径（含 query 或 SPA hash 路由）包含匹配
  if (trimmed.startsWith('/')) {
    return (
      lowerPathname.includes(trimmed) ||
      lowerPathAndSearch.includes(trimmed) ||
      (spaHashPath.length > 0 && spaHashPath.includes(trimmed))
    );
  }

  // 2. 完整 URL 规则（如 https://internal.corp.com/admin）
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const ruleUrl = new URL(trimmed);
      const ruleHost = ruleUrl.hostname.toLowerCase().replace(/\.+$/g, '');
      if (!matchesDomainBoundary(hostname, ruleHost)) {
        return false;
      }
      const rulePath = ruleUrl.pathname.toLowerCase();
      if (rulePath && rulePath !== '/') {
        return lowerPathname.includes(rulePath);
      }
      return true;
    } catch {
      return false;
    }
  }

  // 3. 通配子域名前缀（如 *.corp.com 或 .corp.com）
  if (trimmed.startsWith('*.') || trimmed.startsWith('.')) {
    const cleanDomain = trimmed.replace(/^\*?\./, '').replace(/\.+$/g, '');
    return matchesDomainBoundary(hostname, cleanDomain);
  }

  // 4. 通配主机前缀（如 erp.*）
  if (trimmed.endsWith('.*')) {
    const prefix = trimmed.slice(0, -1); // retains trailing '.'
    return hostname.startsWith(prefix) || hostname.includes(`.${prefix}`);
  }

  // 5. 域名 + 路径组合（如 corp.example.com/admin）
  const slashIndex = trimmed.indexOf('/');
  if (slashIndex > 0) {
    const hostPart = trimmed.slice(0, slashIndex).replace(/:\d+$/, '');
    const pathPart = trimmed.slice(slashIndex);
    return (
      matchesDomainBoundary(hostname, hostPart) &&
      (lowerPathname.includes(pathPart) || lowerPathAndSearch.includes(pathPart))
    );
  }

  // 6. 含点号的域名（可能附带端口号，如 localhost:8080 或 internal.corp.com）
  const hostOnly = trimmed.replace(/:\d+$/, '').replace(/\.+$/g, '');
  if (hostOnly.includes('.')) {
    return matchesDomainBoundary(hostname, hostOnly);
  }

  // 7. 纯关键词（无 '.' 无 '/'，如 intranet / oa / grafana）：按主机标签或路径段安全边界匹配
  if (!hostOnly) return false;
  if (hostname === hostOnly) return true;

  const hostTokens = hostname.split(/[.-]+/).filter(Boolean);
  if (hostTokens.includes(hostOnly)) {
    return true;
  }

  const pathTokens = lowerPathname.split(/[/._-]+/).filter(Boolean);
  if (pathTokens.includes(hostOnly)) {
    return true;
  }

  if (spaHashPath) {
    const hashTokens = spaHashPath.split(/[/._?&=-]+/).filter(Boolean);
    if (hashTokens.includes(hostOnly)) {
      return true;
    }
  }

  return false;
}

/**
 * Layer 1｜隐私直通规则匹配器（纯函数）
 * 命中后必须执行「零正文读取、零网络请求、不挂载 StatusPill / 不拦截」
 */
export function isPrivacyUrl(
  url: string,
  customRules?: readonly string[],
): boolean {
  const trimmed = url.trim();
  if (!trimmed) {
    return true;
  }

  const lowerRaw = trimmed.toLowerCase();

  // 1. 浏览器内部协议与特殊包装协议（如 view-source:、about:、chrome: 等）
  if (lowerRaw.startsWith('view-source:')) {
    return true;
  }
  for (const proto of DEFAULT_PRIVACY_RULES.protocols) {
    if (lowerRaw.startsWith(proto)) {
      return true;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return true;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (DEFAULT_PRIVACY_RULES.protocols.includes(protocol)) {
    return true;
  }
  // 仅对标准 http / https 网页开放语义检测；其余协议（data: / blob: / moz-extension: 等）一律直通
  if (protocol !== 'http:' && protocol !== 'https:') {
    return true;
  }

  const rawHostname = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
  if (!rawHostname) {
    return true;
  }

  const unbracketedHost =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;

  // 2. 本地开发主机名、局域网后缀与私有 IP 段
  if (
    DEFAULT_PRIVACY_RULES.localHosts.includes(rawHostname) ||
    DEFAULT_PRIVACY_RULES.localHosts.includes(unbracketedHost)
  ) {
    return true;
  }

  for (const suffix of DEFAULT_PRIVACY_RULES.localHostSuffixes) {
    if (rawHostname.endsWith(suffix)) {
      return true;
    }
  }

  if (
    isPrivateOrLocalIpv4(rawHostname) ||
    isPrivateOrLocalIpv6(unbracketedHost)
  ) {
    return true;
  }

  // 3. 内置敏感服务域名（精确或子域名点号边界匹配）
  for (const domain of DEFAULT_PRIVACY_RULES.sensitiveDomains) {
    if (matchesDomainBoundary(rawHostname, domain)) {
      return true;
    }
  }

  // 4. 鉴权子域名前缀（login.* / auth.* / sso.* / oauth*）
  const hostLabels = rawHostname.split('.').filter(Boolean);
  const subdomainLabels =
    hostLabels.length > 1 ? hostLabels.slice(0, -1) : hostLabels;

  for (const prefix of DEFAULT_PRIVACY_RULES.authHostPrefixes) {
    if (prefix.endsWith('.')) {
      if (
        rawHostname.startsWith(prefix) ||
        rawHostname.includes(`.${prefix}`)
      ) {
        return true;
      }
    } else if (subdomainLabels.some((label) => label.startsWith(prefix))) {
      return true;
    }
  }

  // 5. 敏感路径关键词（/login、/signin、/oauth、/checkout、/payment 等）
  const lowerPathname = parsed.pathname.toLowerCase();
  const spaHashPath = extractSpaHashPath(parsed.hash);

  for (const keyword of DEFAULT_PRIVACY_RULES.sensitivePathKeywords) {
    if (
      lowerPathname.includes(keyword) ||
      (spaHashPath.length > 0 && spaHashPath.includes(keyword))
    ) {
      return true;
    }
  }

  // 6. 用户自定义隐私直通规则
  if (customRules && customRules.length > 0) {
    const lowerPathAndSearch = `${lowerPathname}${parsed.search.toLowerCase()}`;
    for (const rule of customRules) {
      if (
        matchesCustomPrivacyRule(
          rule,
          rawHostname,
          lowerPathname,
          lowerPathAndSearch,
          spaHashPath,
        )
      ) {
        return true;
      }
    }
  }

  return false;
}
