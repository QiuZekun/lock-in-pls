import React from 'react';
import ReactDOM, { type Root } from 'react-dom/client';
import { FullscreenShield } from '../../src/components/FullscreenShield';
import { IntentCard } from '../../src/components/IntentCard';
import { SoftNudgeToast } from '../../src/components/SoftNudgeToast';
import { StatusPill } from '../../src/components/StatusPill';
import {
  WrapUpModal,
  type WrapUpSaveInput,
} from '../../src/components/WrapUpModal';
import {
  DEFAULT_RUNTIME_STATE,
  DEFAULT_USER_SETTINGS,
} from '../../src/constants/defaults';
import {
  extractPageSnippet,
  extractViewportSnippet,
  extractYoutubeShortsActiveTitle,
  isYoutubeShortsUrl,
} from '../../src/core/extractor';
import { sendBackgroundMessage } from '../../src/core/messaging';
import { extractPageIntentSuggestion } from '../../src/core/page-title';
import { isPrivacyUrl } from '../../src/core/privacy';
import {
  onRuntimeStateChanged,
  onUserSettingsChanged,
} from '../../src/core/storage';
import {
  classifyPage,
  normalizeDomainRule,
  normalizeUrlForCache,
  sanitizeUrlForLlm,
  type PageClassification,
} from '../../src/core/url';
import type {
  CheckPageRequestPayload,
  ContentUiCommandMessage,
  IntentCardSource,
  ShieldTriggerReason,
  StatusPillIndicator,
  StatusPillPayload,
} from '../../src/types/messages';
import type {
  HighRiskSiteRule,
  PillCorner,
  PillVisibilityMode,
  RuntimeState,
  SessionLog,
  SessionState,
  UserSettings,
} from '../../src/types/state';
import {
  computeSessionDurationMin,
  isToggleFocusShortcut,
  mergeIntentSuggestions,
} from '../../src/utils/time';
import './style.css';

/** SPA 路由切换后的 DOM 稳定防抖时长（ms） */
const SPA_DOM_SETTLE_DEBOUNCE_MS = 700;

/** SPA 切换后若 <title> 仍与上一 URL 相同，额外等待 MutationObserver 的上限（ms） */
const TITLE_MUTATION_MAX_WAIT_MS = 800;

/** 专注态轻量 URL 轮询兜底间隔（ms） */
const URL_POLL_INTERVAL_MS = 1_000;

/** 信息流可见停留累计采样步长（ms） */
const FEED_TICK_INTERVAL_MS = 1_000;

/** 搜索框输入顺延宽限期的节流间隔（ms） */
const GRACE_EXTEND_THROTTLE_MS = 400;

/** 捕获阶段 ⌥⇧L 与 chrome.commands UI_OPEN_INTENT_CARD 共享防抖窗口（ms），防止双触发抵消 */
const SHORTCUT_TOGGLE_DEBOUNCE_MS = 200;

/** 空闲态连续 SPA 跳转时在途 CHECK_IDLE_HIGH_RISK 响应递归补查最大深度（防循环保护） */
const MAX_IDLE_PROMPT_RECHECK_DEPTH = 4;

function matchHighRiskDomain(
  url: string,
  rules: readonly HighRiskSiteRule[],
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/g, '');
  if (!hostname) {
    return undefined;
  }

  for (const rule of rules) {
    const cleanDomain = normalizeDomainRule(rule.domain);
    if (!cleanDomain) continue;
    if (hostname === cleanDomain || hostname.endsWith(`.${cleanDomain}`)) {
      return cleanDomain;
    }
  }

  return undefined;
}

/** 门户首页点击「刷新首页去搜正事」跨刷新标记键与有效窗口（ms） */
const PORTAL_RELOAD_SESSION_KEY = '__lock_in_pls_portal_reload_v1__';
const PORTAL_RELOAD_MARKER_MAX_AGE_MS = 15_000;

/** 主流可搜索门户首页站内搜索框选择器（按精准度排序） */
const PORTAL_SEARCH_INPUT_SELECTORS = [
  'input.nav-search-input',
  '#nav-searchform input',
  'yt-searchbox input[name="search_query"]',
  'input#search',
  'input[name="search_query"]',
  'input#search-input',
  'input.search-input',
  '.SearchBar-input input',
  'input[data-testid="SearchBox_Search_Input"]',
  'input#q',
  'input#key',
  'input[type="search"]',
  '[role="searchbox"]',
  'input[name="q"]',
  'input[name="keyword"]',
  'input[name="wd"]',
  'input[aria-label*="搜索"]',
  'input[aria-label*="Search" i]',
  'input[placeholder*="搜索"]',
  'input[placeholder*="Search" i]',
] as const;

const NON_TEXT_INPUT_TYPES = new Set<string>([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'range',
  'color',
  'file',
  'hidden',
  'image',
]);

interface IntentCardUiState {
  open: boolean;
  source: IntentCardSource;
  matchedDomain?: string;
}

type ActiveInterventionState =
  | { kind: 'none' }
  | {
      kind: 'soft_nudge';
      url: string;
      normalizedUrl: string;
      reason: string;
      countdownSec: number;
      canReloadPortal?: boolean;
    }
  | {
      kind: 'fullscreen_shield';
      url: string;
      normalizedUrl: string;
      intent: string;
      reason: string;
      startedAt: number;
      trigger: ShieldTriggerReason;
      canReloadPortal?: boolean;
    };

function isInputLikeElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function isHostSearchOrInputEvent(event: Event): boolean {
  const path =
    typeof event.composedPath === 'function'
      ? event.composedPath()
      : event.target
        ? [event.target]
        : [];

  // 排除扩展自身 Shadow DOM 内部元素的聚焦与输入
  for (const node of path) {
    if (node instanceof Element) {
      if (
        node.tagName.toLowerCase() === 'lock-in-pls-ui' ||
        node.hasAttribute('data-lock-in-pls-root')
      ) {
        return false;
      }
    }
  }

  const candidate = path[0] ?? event.target;
  if (!(candidate instanceof HTMLElement)) {
    return false;
  }

  const tag = candidate.tagName;
  if (tag === 'TEXTAREA') {
    return true;
  }

  if (tag === 'INPUT') {
    const inputType = (
      (candidate as HTMLInputElement).type || 'text'
    ).toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }

  if (
    candidate.isContentEditable ||
    candidate.getAttribute('contenteditable') === 'true'
  ) {
    return true;
  }

  const role = candidate.getAttribute('role')?.toLowerCase();
  return role === 'searchbox' || role === 'combobox' || role === 'textbox';
}

function createLocalPillPayload(
  session: SessionState,
  indicator: StatusPillIndicator,
  reason?: string,
): StatusPillPayload {
  return {
    indicator,
    intent: session.intent,
    startedAt: session.startedAt,
    ...(session.endAt !== undefined ? { endAt: session.endAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

function markPortalReloadInSessionStorage(normalizedUrl: string): void {
  try {
    if ('scrollRestoration' in window.history) {
      window.history.scrollRestoration = 'manual';
    }
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  } catch {
    // 静默忽略滚动重置异常
  }

  try {
    window.sessionStorage.setItem(
      PORTAL_RELOAD_SESSION_KEY,
      JSON.stringify({ url: normalizedUrl, at: Date.now() }),
    );
  } catch {
    // 静默忽略受限存储上下文异常
  }
}

function clearPortalReloadInSessionStorage(): void {
  try {
    window.sessionStorage.removeItem(PORTAL_RELOAD_SESSION_KEY);
  } catch {
    // 静默忽略受限存储上下文异常
  }
}

function consumePortalReloadMarker(expectedNormalizedUrl: string): boolean {
  try {
    const raw = window.sessionStorage.getItem(PORTAL_RELOAD_SESSION_KEY);
    if (!raw) return false;
    window.sessionStorage.removeItem(PORTAL_RELOAD_SESSION_KEY);
    const parsed = JSON.parse(raw) as { url?: unknown; at?: unknown };
    if (
      typeof parsed?.url !== 'string' ||
      typeof parsed?.at !== 'number' ||
      Date.now() - parsed.at > PORTAL_RELOAD_MARKER_MAX_AGE_MS
    ) {
      return false;
    }
    return parsed.url === expectedNormalizedUrl;
  } catch {
    return false;
  }
}

function gentlyFocusPortalSearchBox(): boolean {
  try {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });

    for (const selector of PORTAL_SEARCH_INPUT_SELECTORS) {
      const candidates = document.querySelectorAll<HTMLElement>(selector);
      for (const el of candidates) {
        if (el.closest('lock-in-pls-ui, [data-lock-in-pls-root]')) {
          continue;
        }
        if (
          el instanceof HTMLInputElement &&
          (el.disabled || el.readOnly || NON_TEXT_INPUT_TYPES.has(el.type))
        ) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        const computed = window.getComputedStyle(el);
        if (
          computed.display === 'none' ||
          computed.visibility === 'hidden' ||
          computed.opacity === '0'
        ) {
          continue;
        }
        el.focus({ preventScroll: true });
        window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
        return true;
      }
    }
  } catch {
    // 静默忽略任何宿主 DOM 读取或聚焦异常
  }
  return false;
}

function readDocumentIsFullscreen(): boolean {
  const doc = document as Document & {
    webkitFullscreenElement?: Element | null;
  };
  return Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement);
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  cssInjectionMode: 'ui',
  main(ctx) {
    let runtimeState: RuntimeState = { ...DEFAULT_RUNTIME_STATE };
    let settings: UserSettings = { ...DEFAULT_USER_SETTINGS };
    let pillOverride: StatusPillPayload | null = null;
    let isCurrentPagePrivacy = isPrivacyUrl(
      window.location.href,
      settings.customPrivacyRules,
    );
    let isFullscreen = readDocumentIsFullscreen();
    let intentCard: IntentCardUiState = {
      open: false,
      source: 'high_risk_idle',
    };
    let activeIntervention: ActiveInterventionState = { kind: 'none' };
    let wrapUpSession: SessionState | null = null;
    let localSavedWrapUpId: string | null = null;

    interface MountedShadowPayload {
      root: Root;
      cleanupListeners: () => void;
    }

    let shadowUi: ShadowRootContentScriptUi<MountedShadowPayload> | null = null;
    let isShadowUiMounted = false;
    let reactRoot: Root | null = null;
    let mountGeneration = 0;
    let mountQueue: Promise<void> = Promise.resolve();

    // ======================== 页面检测与定时器运行态 ========================
    let trackedRawUrl = window.location.href;
    let trackedNormalizedUrl = normalizeUrlForCache(trackedRawUrl);
    let lastStableTitle = document.title;
    let lastStableShortsTitle =
      !isCurrentPagePrivacy && isYoutubeShortsUrl(trackedRawUrl)
        ? extractYoutubeShortsActiveTitle(document, window)
        : '';

    let currentClassification: PageClassification = classifyPage(
      trackedRawUrl,
      settings.highRiskDomains,
    );

    let checkSequence = 0;
    const checkedRouteKeys = new Set<string>();
    let pendingRouteKey: string | null = null;
    let inFlightRouteKey: string | null = null;
    let activeGraceRouteKey: string | null = null;
    let graceCompletedRouteKey: string | null = null;
    let lastGraceExtendAt = 0;
    let lastShortcutToggleAt = 0;

    // 空闲态启动询问 / 高危门禁请求递增序号与在途追踪
    let idlePromptSeq = 0;
    let inFlightIdlePromptCount = 0;
    let inFlightIdlePromptUrl: string | null = null;

    // 胶囊换角与折叠写盘序号及已确认持久化回滚基线
    let cornerSaveSeq = 0;
    let cornerRenderRevision = 0;
    let inFlightCornerSeq = 0;
    let lastConfirmedCornerSaveSeq = 0;
    let confirmedPillCorner: PillCorner =
      settings.preferences.pillCorner ?? 'bottom-right';

    let collapsedSaveSeq = 0;
    let inFlightCollapsedSeq = 0;
    let lastConfirmedCollapsedSaveSeq = 0;
    let confirmedPillCollapsed = Boolean(settings.preferences.pillCollapsed);

    let settleDebounceTimer: number | null = null;
    let titleWaitTimer: number | null = null;
    let titleObserver: MutationObserver | null = null;
    let graceTimer: number | null = null;
    let feedTickTimer: number | null = null;
    let urlPollTimer: number | null = null;

    let feedAccumulatedMs = 0;
    let lastFeedTickAt = Date.now();

    const buildRouteSessionKey = (normalizedUrl: string): string | null => {
      if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
        return null;
      }
      return `${runtimeState.session.id}::${runtimeState.session.intent}::${normalizedUrl}`;
    };

    const clearTitleObserver = () => {
      if (titleObserver) {
        titleObserver.disconnect();
        titleObserver = null;
      }
      if (titleWaitTimer !== null) {
        window.clearTimeout(titleWaitTimer);
        titleWaitTimer = null;
      }
    };

    const clearPendingSettle = () => {
      if (settleDebounceTimer !== null) {
        window.clearTimeout(settleDebounceTimer);
        settleDebounceTimer = null;
      }
      clearTitleObserver();
      pendingRouteKey = null;
    };

    const clearGracePeriod = () => {
      if (graceTimer !== null) {
        window.clearTimeout(graceTimer);
        graceTimer = null;
      }
      activeGraceRouteKey = null;
    };

    const clearFeedRecheck = () => {
      if (feedTickTimer !== null) {
        window.clearInterval(feedTickTimer);
        feedTickTimer = null;
      }
      feedAccumulatedMs = 0;
    };

    const clearUrlPoll = () => {
      if (urlPollTimer !== null) {
        window.clearInterval(urlPollTimer);
        urlPollTimer = null;
      }
    };

    const stopAllDetection = () => {
      checkSequence += 1;
      clearPendingSettle();
      clearGracePeriod();
      clearFeedRecheck();
      inFlightRouteKey = null;
      graceCompletedRouteKey = null;
    };

    const shouldKeepUrlPollActive = (): boolean => !ctx.isInvalid;

    const ensureUrlPollRunning = () => {
      if (urlPollTimer !== null || !shouldKeepUrlPollActive()) return;
      urlPollTimer = window.setInterval(() => {
        if (!shouldKeepUrlPollActive()) {
          clearUrlPoll();
          return;
        }
        if (window.location.href !== trackedRawUrl) {
          handleUrlChangeDetected();
        }
      }, URL_POLL_INTERVAL_MS);
    };

    const startFeedRecheckLoopIfNeeded = () => {
      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session ||
        isCurrentPagePrivacy ||
        !currentClassification.isFeed ||
        activeGraceRouteKey !== null
      ) {
        clearFeedRecheck();
        return;
      }

      if (feedTickTimer !== null) {
        return;
      }

      feedAccumulatedMs = 0;
      lastFeedTickAt = Date.now();

      feedTickTimer = window.setInterval(() => {
        if (
          ctx.isInvalid ||
          runtimeState.mode !== 'focusing' ||
          !runtimeState.session ||
          isCurrentPagePrivacy ||
          !currentClassification.isFeed ||
          activeGraceRouteKey !== null
        ) {
          clearFeedRecheck();
          return;
        }

        const now = Date.now();
        const rawDelta = Math.max(0, now - lastFeedTickAt);
        lastFeedTickAt = now;

        if (
          document.visibilityState !== 'visible' ||
          inFlightRouteKey !== null ||
          pendingRouteKey !== null ||
          activeIntervention.kind === 'fullscreen_shield'
        ) {
          return;
        }

        // 限制单步累加最大 2.5s，避免系统休眠唤醒后误判已连续浏览 60s
        feedAccumulatedMs += Math.min(rawDelta, 2_500);
        const thresholdMs =
          Math.max(5, settings.preferences.feedRecheckSec) * 1_000;

        if (feedAccumulatedMs >= thresholdMs) {
          feedAccumulatedMs = 0;
          void runCheckPageRequest({
            useViewport: true,
            isFeedRecheck: true,
          });
        }
      }, FEED_TICK_INTERVAL_MS);
    };

    const runCheckPageRequest = async (options: {
      useViewport: boolean;
      isFeedRecheck: boolean;
    }): Promise<void> => {
      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session
      ) {
        return;
      }

      const targetUrl = window.location.href;

      // Layer 1 前置硬拦截：命中隐私直通时零正文读取、零网络请求、不挂载 StatusPill
      if (isPrivacyUrl(targetUrl, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      const normalizedUrl = normalizeUrlForCache(targetUrl);
      const routeKey = buildRouteSessionKey(normalizedUrl);
      if (!routeKey) return;

      // 防止同一路由并发发起重复 CHECK_PAGE 请求
      if (inFlightRouteKey === routeKey && !options.isFeedRecheck) {
        return;
      }

      const previousPillOverride = pillOverride;
      const activeSession = runtimeState.session;
      const requestSessionId = activeSession.id;
      const requestIntent = activeSession.intent;
      const requestNormalizedUrl = normalizedUrl;

      inFlightRouteKey = routeKey;
      pendingRouteKey = null;

      // QA-07：信息流 60s 周期重检仅使用当前视口可见文本；
      // 若视口无文本，严禁回退 extractPageSnippet 抓取屏幕外旧文章，直接恢复状态等待下一周期。
      let snippet: string;
      if (options.isFeedRecheck) {
        snippet = extractViewportSnippet(document, window);
        if (!snippet.trim()) {
          if (inFlightRouteKey === routeKey) {
            inFlightRouteKey = null;
          }
          pillOverride = previousPillOverride;
          scheduleUiSync();
          startFeedRecheckLoopIfNeeded();
          return;
        }
      } else {
        snippet = options.useViewport
          ? extractViewportSnippet(document, window)
          : extractPageSnippet(document, targetUrl);

        if (!snippet && options.useViewport) {
          snippet = extractPageSnippet(document, targetUrl);
        }
      }

      const seq = ++checkSequence;
      const classification = classifyPage(targetUrl, settings.highRiskDomains);
      currentClassification = classification;
      lastStableTitle = document.title || lastStableTitle;

      // 1. 请求前将 StatusPill 切为蓝色脉冲「语义检测中」
      pillOverride = createLocalPillPayload(
        activeSession,
        'checking',
        '正在分析当前页面语义...',
      );
      scheduleUiSync();

      let resolvedTitle = document.title || '';
      if (isYoutubeShortsUrl(targetUrl)) {
        const activeShortsTitle = extractYoutubeShortsActiveTitle(
          document,
          window,
        );
        if (activeShortsTitle) {
          lastStableShortsTitle = activeShortsTitle;
          if (!resolvedTitle.includes(activeShortsTitle)) {
            resolvedTitle = `${activeShortsTitle} - YouTube Shorts`;
          }
        }
      }

      const requestPayload: CheckPageRequestPayload = {
        url: targetUrl,
        title: resolvedTitle,
        pageType: options.isFeedRecheck ? 'feed' : classification.pageType,
        snippet,
        ...(options.isFeedRecheck ? { isFeedRecheck: true } : {}),
      };

      const res = await sendBackgroundMessage({
        type: 'CHECK_PAGE',
        payload: requestPayload,
      });

      if (inFlightRouteKey === routeKey) {
        inFlightRouteKey = null;
      }

      // QA-08：消费响应前同时校验检测序号、会话 ID、专注意图与当前归一化 URL，任一不匹配立即丢弃过期结果
      if (
        ctx.isInvalid ||
        seq !== checkSequence ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session ||
        runtimeState.session.id !== requestSessionId ||
        runtimeState.session.intent !== requestIntent ||
        normalizeUrlForCache(window.location.href) !== requestNormalizedUrl
      ) {
        return;
      }

      if (isPrivacyUrl(window.location.href, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      checkedRouteKeys.add(routeKey);

      if (!res.ok) {
        activeIntervention = { kind: 'none' };
        pillOverride = createLocalPillPayload(
          runtimeState.session,
          'degraded',
          '检测服务暂不可用，已放行',
        );
        console.info('[lock-in-pls] Check result', {
          layer: 'llm',
          status: 'uncertain',
          degraded: true,
          intervention: 'none',
          pageType: requestPayload.pageType,
          isFeedRecheck: Boolean(requestPayload.isFeedRecheck),
          reason: '检测服务暂不可用，已放行',
          url: sanitizeUrlForLlm(targetUrl),
        });
        scheduleUiSync();
        startFeedRecheckLoopIfNeeded();
        return;
      }

      if (res.data.layer === 'privacy') {
        enterPrivacyPassThrough();
        return;
      }

      const verdict = res.data.verdict;
      const resolvedIndicator: StatusPillIndicator =
        res.data.pill?.indicator ??
        (verdict?.degraded
          ? 'degraded'
          : verdict?.status === 'off_track'
            ? 'off_track'
            : 'on_track');

      const resolvedReason = res.data.pill?.reason ?? verdict?.reason;

      pillOverride =
        res.data.pill ??
        createLocalPillPayload(
          runtimeState.session,
          resolvedIndicator,
          resolvedReason,
        );

      // 3. 消费 intervention 指令更新页面软提醒或全屏遮罩
      if (res.data.intervention === 'fullscreen_shield') {
        activeIntervention = {
          kind: 'fullscreen_shield',
          url: targetUrl,
          normalizedUrl,
          intent: runtimeState.session.intent,
          reason: resolvedReason || '当前页面内容与本次专注意图无关',
          startedAt: runtimeState.session.startedAt,
          trigger: res.data.shieldTrigger ?? 'consecutive_off_track',
          ...(res.data.canReloadPortal !== undefined
            ? { canReloadPortal: res.data.canReloadPortal }
            : {}),
        };
      } else if (res.data.intervention === 'soft_nudge') {
        // 若当前已在展示全屏遮罩，保持门禁不降级为软提醒
        if (activeIntervention.kind === 'fullscreen_shield') {
          activeIntervention = {
            ...activeIntervention,
            url: targetUrl,
            normalizedUrl,
            intent: runtimeState.session.intent,
            reason: resolvedReason || activeIntervention.reason,
            ...(res.data.canReloadPortal !== undefined
              ? { canReloadPortal: res.data.canReloadPortal }
              : {}),
          };
        } else if (document.visibilityState !== 'visible') {
          // QA-09：页面已切到后台不可见时不挂载软提醒，待下次切回由 tab_activated 重新判定
          activeIntervention = { kind: 'none' };
        } else if (
          activeIntervention.kind === 'soft_nudge' &&
          activeIntervention.normalizedUrl === normalizedUrl
        ) {
          activeIntervention = {
            ...activeIntervention,
            url: targetUrl,
            reason: resolvedReason || activeIntervention.reason,
            ...(res.data.canReloadPortal !== undefined
              ? { canReloadPortal: res.data.canReloadPortal }
              : {}),
          };
        } else {
          activeIntervention = {
            kind: 'soft_nudge',
            url: targetUrl,
            normalizedUrl,
            reason: resolvedReason || '当前页面疑似偏离专注意图',
            countdownSec:
              res.data.softNudgeSec ?? settings.preferences.softNudgeSec,
            ...(res.data.canReloadPortal !== undefined
              ? { canReloadPortal: res.data.canReloadPortal }
              : {}),
          };
        }
      } else {
        activeIntervention = { kind: 'none' };
      }

      // 4. 输出干净的结构化控制台日志（绝不包含 API Key，URL 经脱敏处理）
      console.info('[lock-in-pls] Check result', {
        layer: res.data.layer,
        status: verdict?.status ?? 'on_track',
        degraded: Boolean(verdict?.degraded),
        intervention: res.data.intervention,
        pageType: requestPayload.pageType,
        isFeedRecheck: Boolean(requestPayload.isFeedRecheck),
        reason: resolvedReason ?? '',
        url: sanitizeUrlForLlm(targetUrl),
      });

      scheduleUiSync();
      startFeedRecheckLoopIfNeeded();
    };

    const startGracePeriod = (routeKey: string) => {
      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session
      ) {
        return;
      }

      // QA-08：进入新宽限期时统一递增 checkSequence 并清空飞行键，作废旧页面飞行中请求
      checkSequence += 1;
      inFlightRouteKey = null;
      clearPendingSettle();
      clearFeedRecheck();

      const graceSec = settings.preferences.gracePeriodSec;
      if (!Number.isFinite(graceSec) || graceSec <= 0) {
        graceCompletedRouteKey = routeKey;
        void runCheckPageRequest({
          useViewport: true,
          isFeedRecheck: false,
        });
        return;
      }

      activeGraceRouteKey = routeKey;
      pillOverride = createLocalPillPayload(
        runtimeState.session,
        'grace',
        `搜索过渡宽限中（${Math.round(graceSec)}s）`,
      );
      scheduleUiSync();

      // 若本次进入宽限期来自门户首页「刷新首页去搜正事」，温和滚回顶部并尝试轻柔聚焦站内搜索框
      if (
        currentClassification.isPortalHome &&
        currentClassification.homePolicy === 'searchable_portal' &&
        consumePortalReloadMarker(trackedNormalizedUrl)
      ) {
        const expectedNorm = trackedNormalizedUrl;
        const focusedImmediately = gentlyFocusPortalSearchBox();
        if (!focusedImmediately) {
          window.setTimeout(() => {
            if (
              !ctx.isInvalid &&
              activeGraceRouteKey === routeKey &&
              normalizeUrlForCache(window.location.href) === expectedNorm
            ) {
              const ok = gentlyFocusPortalSearchBox();
              if (!ok) {
                window.setTimeout(() => {
                  if (
                    !ctx.isInvalid &&
                    activeGraceRouteKey === routeKey &&
                    normalizeUrlForCache(window.location.href) === expectedNorm
                  ) {
                    gentlyFocusPortalSearchBox();
                  }
                }, 380);
              }
            }
          }, 180);
        }
        window.setTimeout(() => {
          try {
            if ('scrollRestoration' in window.history) {
              window.history.scrollRestoration = 'auto';
            }
          } catch {
            // Ignore scrollRestoration reset errors
          }
        }, 800);
      }

      const armGraceTimeout = () => {
        if (graceTimer !== null) {
          window.clearTimeout(graceTimer);
        }
        const durationMs =
          Math.max(1, settings.preferences.gracePeriodSec) * 1_000;

        graceTimer = window.setTimeout(() => {
          graceTimer = null;
          if (
            ctx.isInvalid ||
            activeGraceRouteKey !== routeKey ||
            runtimeState.mode !== 'focusing' ||
            !runtimeState.session
          ) {
            return;
          }

          activeGraceRouteKey = null;
          graceCompletedRouteKey = routeKey;

          // 宽限期满仍停留在首页/搜索/信息流，立即采用视口可见文本送检一次
          void runCheckPageRequest({
            useViewport: true,
            isFeedRecheck: false,
          });
        }, durationMs);
      };

      armGraceTimeout();
    };

    const extendGracePeriodOnUserInput = () => {
      if (
        activeGraceRouteKey === null ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session
      ) {
        return;
      }

      const now = Date.now();
      if (now - lastGraceExtendAt < GRACE_EXTEND_THROTTLE_MS) {
        return;
      }
      lastGraceExtendAt = now;

      const activeKey = activeGraceRouteKey;
      if (graceTimer !== null) {
        window.clearTimeout(graceTimer);
      }

      const graceSec = Math.max(1, settings.preferences.gracePeriodSec);
      pillOverride = createLocalPillPayload(
        runtimeState.session,
        'grace',
        `搜索输入中，已顺延宽限（${Math.round(graceSec)}s）`,
      );
      scheduleUiSync();

      graceTimer = window.setTimeout(() => {
        graceTimer = null;
        if (
          ctx.isInvalid ||
          activeGraceRouteKey !== activeKey ||
          runtimeState.mode !== 'focusing' ||
          !runtimeState.session
        ) {
          return;
        }
        activeGraceRouteKey = null;
        graceCompletedRouteKey = activeKey;
        void runCheckPageRequest({
          useViewport: true,
          isFeedRecheck: false,
        });
      }, graceSec * 1_000);
    };

    const scheduleSettledContentCheck = (
      routeKey: string,
      options: {
        isSpaTransition: boolean;
        previousTitle?: string;
        previousShortsTitle?: string;
      },
    ) => {
      clearGracePeriod();
      clearFeedRecheck();
      clearPendingSettle();

      pendingRouteKey = routeKey;
      const seq = ++checkSequence;

      settleDebounceTimer = window.setTimeout(() => {
        settleDebounceTimer = null;
        if (
          ctx.isInvalid ||
          seq !== checkSequence ||
          runtimeState.mode !== 'focusing' ||
          !runtimeState.session
        ) {
          return;
        }

        if (
          isCurrentPagePrivacy ||
          isPrivacyUrl(window.location.href, settings.customPrivacyRules)
        ) {
          enterPrivacyPassThrough();
          return;
        }

        const prevTitleTrimmed = options.previousTitle?.trim() ?? '';
        const currentTitleTrimmed = document.title.trim();
        const prevShortsTrimmed = options.previousShortsTitle?.trim() ?? '';
        const onShorts = isYoutubeShortsUrl(window.location.href);
        const currentShortsTitle = onShorts
          ? extractYoutubeShortsActiveTitle(document, window).trim()
          : '';

        // YouTube Shorts 上下滑切换（/shorts/id1 -> /shorts/id2）或从主页点进 Shorts 时，
        // 若 ytd-reel-video-renderer[is-active] 尚未完成切换或仍停留在上一条标题，额外用 MutationObserver 等待新活跃节点就绪
        const shortsPending =
          onShorts &&
          (!currentShortsTitle ||
            (prevShortsTrimmed.length > 0 &&
              currentShortsTitle === prevShortsTrimmed));

        // 常规 SPA 切换后若 document.title 仍与上一 URL 相同，最多额外用 MutationObserver 等待 800ms
        const titlePending =
          !onShorts &&
          options.isSpaTransition &&
          prevTitleTrimmed.length > 0 &&
          currentTitleTrimmed === prevTitleTrimmed;

        if (shortsPending || titlePending) {
          let settled = false;
          const finishWait = () => {
            if (settled) return;
            settled = true;
            clearTitleObserver();
            if (
              ctx.isInvalid ||
              seq !== checkSequence ||
              runtimeState.mode !== 'focusing' ||
              isCurrentPagePrivacy ||
              isPrivacyUrl(window.location.href, settings.customPrivacyRules)
            ) {
              if (
                isPrivacyUrl(window.location.href, settings.customPrivacyRules)
              ) {
                enterPrivacyPassThrough();
              }
              return;
            }
            void runCheckPageRequest({
              useViewport: false,
              isFeedRecheck: false,
            });
          };

          if (typeof MutationObserver !== 'undefined') {
            const observeTarget = onShorts
              ? (document.querySelector('ytd-shorts') ??
                document.querySelector('#shorts-container') ??
                document.body ??
                document.documentElement)
              : (document.querySelector('title') ??
                document.head ??
                document.documentElement);

            if (observeTarget) {
              titleObserver = new MutationObserver(() => {
                if (onShorts) {
                  const latestShortsTitle = extractYoutubeShortsActiveTitle(
                    document,
                    window,
                  ).trim();
                  if (
                    latestShortsTitle.length > 0 &&
                    latestShortsTitle !== prevShortsTrimmed
                  ) {
                    finishWait();
                  }
                  return;
                }
                if (document.title.trim() !== prevTitleTrimmed) {
                  finishWait();
                }
              });
              titleObserver.observe(observeTarget, {
                subtree: true,
                childList: true,
                characterData: true,
                ...(onShorts
                  ? { attributes: true, attributeFilter: ['is-active'] }
                  : {}),
              });
            }
          }

          titleWaitTimer = window.setTimeout(
            finishWait,
            TITLE_MUTATION_MAX_WAIT_MS,
          );
          return;
        }

        void runCheckPageRequest({
          useViewport: false,
          isFeedRecheck: false,
        });
      }, SPA_DOM_SETTLE_DEBOUNCE_MS);
    };

    function enterPrivacyPassThrough() {
      isCurrentPagePrivacy = true;
      idlePromptSeq += 1;
      inFlightIdlePromptUrl = null;
      pillOverride = null;
      activeIntervention = { kind: 'none' };
      intentCard = { ...intentCard, open: false };
      wrapUpSession = null;
      stopAllDetection();
      ensureUrlPollRunning();
      scheduleUiSync();
    }

    const evaluateFocusingRoute = (options: {
      trigger: 'init' | 'state_change' | 'spa_nav' | 'tab_activated' | 'settings_change';
      previousTitle?: string;
      previousShortsTitle?: string;
    }) => {
      if (ctx.isInvalid) return;

      if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
        if (isPrivacyUrl(window.location.href, settings.customPrivacyRules)) {
          enterPrivacyPassThrough();
          return;
        }
        isCurrentPagePrivacy = false;
        activeIntervention = { kind: 'none' };
        checkedRouteKeys.clear();
        stopAllDetection();
        ensureUrlPollRunning();
        scheduleUiSync();
        return;
      }

      const currentUrl = window.location.href;
      trackedRawUrl = currentUrl;
      trackedNormalizedUrl = normalizeUrlForCache(currentUrl);

      // Layer 1 隐私直通校验：命中即停止一切检测并卸载 StatusPill
      if (isPrivacyUrl(currentUrl, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      isCurrentPagePrivacy = false;
      ensureUrlPollRunning();

      currentClassification = classifyPage(
        currentUrl,
        settings.highRiskDomains,
      );

      const routeKey = buildRouteSessionKey(trackedNormalizedUrl);
      if (!routeKey) return;

      // 若该路由已有正在等待防抖、宽限或飞行中的请求，避免并发重复触发
      if (
        pendingRouteKey === routeKey ||
        inFlightRouteKey === routeKey ||
        activeGraceRouteKey === routeKey
      ) {
        scheduleUiSync();
        return;
      }

      // 命中高危站首页 / 信息流 / 搜索结果页且本轮尚未走过宽限期 -> 启动 45s 宽限期
      if (
        currentClassification.isGraceEligible &&
        graceCompletedRouteKey !== routeKey
      ) {
        startGracePeriod(routeKey);
        return;
      }

      // tab_activated：
      // - 普通内容页：首次前台激活尚未采样时遵守 700ms DOM 稳定防抖（QA-19）；已采样过的页面保留快速路径
      // - 信息流页：已完成首检且非 degraded 时交由 60s 可见停留重检接管，避免切 Tab 频繁消耗 Token
      if (options.trigger === 'tab_activated') {
        if (
          activeIntervention.kind === 'fullscreen_shield' &&
          activeIntervention.normalizedUrl === trackedNormalizedUrl
        ) {
          scheduleUiSync();
          return;
        }
        if (
          currentClassification.isFeed &&
          pillOverride !== null &&
          pillOverride.indicator !== 'degraded' &&
          pillOverride.indicator !== 'off_track'
        ) {
          startFeedRecheckLoopIfNeeded();
          scheduleUiSync();
          return;
        }
        if (!currentClassification.isFeed && !checkedRouteKeys.has(routeKey)) {
          scheduleUiSync();
          scheduleSettledContentCheck(routeKey, {
            isSpaTransition: false,
            previousTitle: options.previousTitle,
            previousShortsTitle: options.previousShortsTitle,
          });
          return;
        }
        clearGracePeriod();
        void runCheckPageRequest({
          useViewport: currentClassification.isFeed,
          isFeedRecheck: false,
        });
        return;
      }

      scheduleUiSync();
      scheduleSettledContentCheck(routeKey, {
        isSpaTransition: options.trigger === 'spa_nav',
        previousTitle: options.previousTitle,
        previousShortsTitle: options.previousShortsTitle,
      });
    };

    function handleUrlChangeDetected() {
      const nextRawUrl = window.location.href;
      if (nextRawUrl === trackedRawUrl) {
        return;
      }

      const prevNormalizedUrl = trackedNormalizedUrl;
      const prevTitle = lastStableTitle;
      const prevShortsTitle = lastStableShortsTitle;

      trackedRawUrl = nextRawUrl;
      trackedNormalizedUrl = normalizeUrlForCache(nextRawUrl);
      if (!isYoutubeShortsUrl(nextRawUrl)) {
        lastStableShortsTitle = '';
      }

      if (isPrivacyUrl(nextRawUrl, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      const wasPrivacy = isCurrentPagePrivacy;
      isCurrentPagePrivacy = false;
      ensureUrlPollRunning();

      if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
        lastStableTitle = document.title || lastStableTitle;
        const hadInFlightIdleCheck = inFlightIdlePromptCount > 0;
        const alreadyCheckingTargetUrl =
          hadInFlightIdleCheck && inFlightIdlePromptUrl === nextRawUrl;

        if (!alreadyCheckingTargetUrl) {
          idlePromptSeq += 1;
          inFlightIdlePromptUrl = null;
        }

        if (wasPrivacy || intentCard.open) {
          scheduleUiSync();
        }

        if (
          !alreadyCheckingTargetUrl &&
          runtimeState.mode === 'idle' &&
          !isCurrentPagePrivacy &&
          !intentCard.open &&
          wrapUpSession === null &&
          activeIntervention.kind !== 'fullscreen_shield' &&
          (wasPrivacy ||
            Boolean(runtimeState.pendingStartupPrompt) ||
            Boolean(
              matchHighRiskDomain(nextRawUrl, settings.highRiskDomains),
            ) ||
            hadInFlightIdleCheck)
        ) {
          void checkAndOpenIdlePrompt();
        }
        return;
      }

      // 仅追踪参数或纯锚点 hash 变化（且并非从隐私路径跳出）时，不重复触发检测
      if (!wasPrivacy && trackedNormalizedUrl === prevNormalizedUrl) {
        lastStableTitle = document.title || lastStableTitle;
        return;
      }

      // 真实 SPA 路由切换：递增 checkSequence 作废旧页面飞行请求，清理旧软提醒/全屏遮罩与挂起状态，启动新路由判定
      checkSequence += 1;
      activeIntervention = { kind: 'none' };
      pillOverride = null;
      clearPendingSettle();
      clearGracePeriod();
      clearFeedRecheck();
      inFlightRouteKey = null;

      evaluateFocusingRoute({
        trigger: 'spa_nav',
        previousTitle: prevTitle,
        previousShortsTitle: prevShortsTitle,
      });
    }

    // ======================== UI 事件回调 ========================
    const handleStartFocus = async (intent: string, durationMin?: number) => {
      const res = await sendBackgroundMessage({
        type: 'START_FOCUS',
        payload: {
          intent,
          ...(durationMin !== undefined ? { durationMin } : {}),
          originSource: intentCard.source,
        },
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      intentCard = { ...intentCard, open: false };
      applyIncomingRuntimeState(res.data.runtimeState);
    };

    const handleStartLeisure = async (options: {
      durationMin?: number;
      untilEndOfDay?: boolean;
    }) => {
      const res = await sendBackgroundMessage({
        type: 'START_LEISURE',
        payload: options,
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      intentCard = { ...intentCard, open: false };
      applyIncomingRuntimeState(res.data.runtimeState);
    };

    const handleSwitchIntent = async (nextIntent: string) => {
      const res = await sendBackgroundMessage({
        type: 'SWITCH_INTENT',
        payload: { intent: nextIntent },
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      intentCard = { ...intentCard, open: false };
      applyIncomingRuntimeState(res.data.runtimeState);
    };

    const handlePillCornerChange = async (nextCorner: PillCorner) => {
      const seq = ++cornerSaveSeq;
      cornerRenderRevision += 1;
      inFlightCornerSeq = seq;

      settings = {
        ...settings,
        preferences: {
          ...settings.preferences,
          pillCorner: nextCorner,
        },
      };
      scheduleUiSync();

      try {
        const res = await sendBackgroundMessage({
          type: 'UPDATE_USER_SETTINGS',
          payload: {
            patch: {
              preferences: { pillCorner: nextCorner },
            },
          },
        });
        if (ctx.isInvalid) return;

        if (res.ok) {
          if (seq >= lastConfirmedCornerSaveSeq) {
            lastConfirmedCornerSaveSeq = seq;
            confirmedPillCorner =
              res.data.settings.preferences.pillCorner ?? nextCorner;
          }
          if (seq === cornerSaveSeq) {
            inFlightCornerSeq = 0;
            cornerRenderRevision += 1;
            settings = {
              ...res.data.settings,
              preferences: {
                ...res.data.settings.preferences,
                ...(inFlightCollapsedSeq > 0
                  ? { pillCollapsed: settings.preferences.pillCollapsed }
                  : {}),
              },
            };
            scheduleUiSync();
          }
          return;
        }
      } catch {
        if (ctx.isInvalid) return;
      }

      if (seq === cornerSaveSeq) {
        inFlightCornerSeq = 0;
        cornerRenderRevision += 1;
        settings = {
          ...settings,
          preferences: {
            ...settings.preferences,
            pillCorner: confirmedPillCorner,
          },
        };
        scheduleUiSync();
      }
    };

    const handlePillCollapsedChange = async (nextCollapsed: boolean) => {
      const seq = ++collapsedSaveSeq;
      inFlightCollapsedSeq = seq;

      settings = {
        ...settings,
        preferences: {
          ...settings.preferences,
          pillCollapsed: nextCollapsed,
        },
      };
      scheduleUiSync();

      try {
        const res = await sendBackgroundMessage({
          type: 'UPDATE_USER_SETTINGS',
          payload: {
            patch: {
              preferences: { pillCollapsed: nextCollapsed },
            },
          },
        });
        if (ctx.isInvalid) return;

        if (res.ok) {
          if (seq >= lastConfirmedCollapsedSaveSeq) {
            lastConfirmedCollapsedSaveSeq = seq;
            confirmedPillCollapsed = Boolean(
              res.data.settings.preferences.pillCollapsed ?? nextCollapsed,
            );
          }
          if (seq === collapsedSaveSeq) {
            inFlightCollapsedSeq = 0;
            settings = {
              ...res.data.settings,
              preferences: {
                ...res.data.settings.preferences,
                ...(inFlightCornerSeq > 0
                  ? { pillCorner: settings.preferences.pillCorner }
                  : {}),
              },
            };
            scheduleUiSync();
          }
          return;
        }
      } catch {
        if (ctx.isInvalid) return;
      }

      if (seq === collapsedSaveSeq) {
        inFlightCollapsedSeq = 0;
        settings = {
          ...settings,
          preferences: {
            ...settings.preferences,
            pillCollapsed: confirmedPillCollapsed,
          },
        };
        scheduleUiSync();
      }
    };

    const handleOpenIntentCardFromPill = () => {
      if (ctx.isInvalid) return;

      if (window.location.href !== trackedRawUrl) {
        handleUrlChangeDetected();
      }

      if (
        isCurrentPagePrivacy ||
        isPrivacyUrl(window.location.href, settings.customPrivacyRules)
      ) {
        enterPrivacyPassThrough();
        return;
      }

      if (
        activeIntervention.kind === 'fullscreen_shield' ||
        wrapUpSession !== null
      ) {
        return;
      }

      // 严禁降级覆盖已激活的 high_risk_idle 强制门禁或 startup 开机显式表态询问卡
      if (
        intentCard.open &&
        (intentCard.source === 'high_risk_idle' ||
          intentCard.source === 'startup') &&
        runtimeState.mode === 'idle'
      ) {
        scheduleUiSync();
        return;
      }

      intentCard = {
        open: true,
        source: 'pill',
      };
      scheduleUiSync();
    };

    const handleEndLeisureToFocus = async () => {
      const res = await sendBackgroundMessage({ type: 'END_LEISURE' });
      if (!res.ok || ctx.isInvalid) {
        return;
      }
      applyIncomingRuntimeState(res.data.runtimeState);
      handleOpenIntentCardFromPill();
    };

    const handleEndLeisureToIdle = async () => {
      const res = await sendBackgroundMessage({ type: 'END_LEISURE' });
      if (!res.ok || ctx.isInvalid) {
        return;
      }
      applyIncomingRuntimeState(res.data.runtimeState);
      if (res.data.runtimeState.mode === 'idle') {
        await checkAndOpenIdlePrompt();
      }
    };

    const handleCompleteFocus = async () => {
      if (settings.preferences.enableWrapUp && runtimeState.session) {
        const snapshot = runtimeState.session;
        activeIntervention = { kind: 'none' };
        pillOverride = null;
        intentCard = { ...intentCard, open: false };
        stopAllDetection();
        wrapUpSession = snapshot;
        scheduleUiSync();
        return;
      }

      const res = await sendBackgroundMessage({
        type: 'COMPLETE_FOCUS',
        payload: { skipWrapUp: true },
      });
      if (res.ok) {
        applyIncomingRuntimeState(res.data.runtimeState);
      }
    };

    const handleSaveWrapUp = async ({
      takeaway,
      refs,
      sessionSnapshot,
    }: WrapUpSaveInput): Promise<SessionLog> => {
      localSavedWrapUpId = sessionSnapshot.id;
      const res = await sendBackgroundMessage({
        type: 'COMPLETE_FOCUS',
        payload: {
          takeaway,
          refs,
          sessionSnapshot,
        },
      });
      if (!res.ok) {
        localSavedWrapUpId = null;
        throw new Error(res.error);
      }
      applyIncomingRuntimeState(res.data.runtimeState);
      if (res.data.log) {
        return res.data.log;
      }
      const endedAt = Date.now();
      return {
        id: sessionSnapshot.id,
        intent: sessionSnapshot.intent,
        startedAt: sessionSnapshot.startedAt,
        endedAt,
        durationMin: computeSessionDurationMin(sessionSnapshot, endedAt),
        takeaway,
        refs,
        nudgeCount: sessionSnapshot.nudgeCount,
      };
    };

    const handleSkipWrapUp = async (sessionSnapshot: SessionState) => {
      localSavedWrapUpId = null;
      const res = await sendBackgroundMessage({
        type: 'COMPLETE_FOCUS',
        payload: {
          skipWrapUp: true,
          sessionSnapshot,
        },
      });
      if (res.ok) {
        const nextState = res.data.runtimeState;
        const nextPending =
          nextState.mode === 'idle' &&
          settings.preferences.enableWrapUp &&
          nextState.pendingWrapUpSession &&
          nextState.pendingWrapUpSession.id !== sessionSnapshot.id
            ? nextState.pendingWrapUpSession
            : null;
        wrapUpSession = nextPending;
        applyIncomingRuntimeState(nextState);
      } else {
        wrapUpSession = null;
        scheduleUiSync();
      }
    };

    const handleCloseWrapUp = () => {
      const closedId = wrapUpSession?.id;
      localSavedWrapUpId = null;
      const nextPending =
        runtimeState.mode === 'idle' &&
        settings.preferences.enableWrapUp &&
        runtimeState.pendingWrapUpSession &&
        runtimeState.pendingWrapUpSession.id !== closedId
          ? runtimeState.pendingWrapUpSession
          : null;
      wrapUpSession = nextPending;
      scheduleUiSync();
      if (nextPending !== null) {
        void sendBackgroundMessage({ type: 'GET_STATE' });
      }
    };

    const handleCancelFocus = async () => {
      const res = await sendBackgroundMessage({ type: 'CANCEL_FOCUS' });
      if (res.ok) {
        applyIncomingRuntimeState(res.data.runtimeState);
      }
    };

    const handleDismissIntentCard = () => {
      // 高危站空闲门禁必须明确选择开启专注或纯休闲，不可直接关闭绕过
      if (intentCard.source === 'high_risk_idle') {
        return;
      }
      const wasStartupPrompt = intentCard.source === 'startup';
      intentCard = { ...intentCard, open: false };
      scheduleUiSync();
      if (wasStartupPrompt) {
        void sendBackgroundMessage({ type: 'DISMISS_STARTUP_PROMPT' });
      }
    };

    const handleShortcutToggle = () => {
      if (ctx.isInvalid) return;

      if (window.location.href !== trackedRawUrl) {
        handleUrlChangeDetected();
      }

      // 隐私直通页保持零打扰、零挂载
      if (
        isCurrentPagePrivacy ||
        isPrivacyUrl(window.location.href, settings.customPrivacyRules)
      ) {
        return;
      }

      // 全屏遮罩或收尾弹窗激活期间，快捷键不可绕过当前门禁
      if (
        activeIntervention.kind === 'fullscreen_shield' ||
        wrapUpSession !== null
      ) {
        return;
      }

      // 高危站空闲门禁与开机/重开窗口首次询问卡开启期间不可被快捷键直接关闭或降级覆盖
      if (
        intentCard.open &&
        (intentCard.source === 'high_risk_idle' ||
          intentCard.source === 'startup') &&
        runtimeState.mode === 'idle'
      ) {
        scheduleUiSync();
        return;
      }

      const now = Date.now();
      if (now - lastShortcutToggleAt < SHORTCUT_TOGGLE_DEBOUNCE_MS) {
        return;
      }
      lastShortcutToggleAt = now;

      if (
        intentCard.open &&
        (intentCard.source === 'shortcut' || intentCard.source === 'pill')
      ) {
        intentCard = { ...intentCard, open: false };
        scheduleUiSync();
        return;
      }

      intentCard = {
        open: true,
        source: 'shortcut',
      };
      scheduleUiSync();
    };

    const handleTimerExpired = () => {
      void sendBackgroundMessage({ type: 'GET_STATE' }).then((res) => {
        if (res.ok) {
          confirmedPillCorner =
            res.data.settings.preferences.pillCorner ?? 'bottom-right';
          confirmedPillCollapsed = Boolean(
            res.data.settings.preferences.pillCollapsed,
          );
          if (inFlightCornerSeq === 0) {
            cornerRenderRevision += 1;
          }
          settings = {
            ...res.data.settings,
            preferences: {
              ...res.data.settings.preferences,
              ...(inFlightCornerSeq > 0
                ? { pillCorner: settings.preferences.pillCorner }
                : {}),
              ...(inFlightCollapsedSeq > 0
                ? { pillCollapsed: settings.preferences.pillCollapsed }
                : {}),
            },
          };
          applyIncomingRuntimeState(res.data.runtimeState);
        }
      });
    };

    const handleSoftNudgeExpired = async () => {
      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session ||
        isCurrentPagePrivacy
      ) {
        activeIntervention = { kind: 'none' };
        scheduleUiSync();
        return;
      }

      const expiredSessionId = runtimeState.session.id;
      const expiredIntent = runtimeState.session.intent;
      const expiredUrl = window.location.href;
      const expiredNormalizedUrl = normalizeUrlForCache(expiredUrl);
      const currentReason =
        activeIntervention.kind !== 'none'
          ? activeIntervention.reason
          : (pillOverride?.reason ?? '当前页面内容与本次专注意图无关');

      const res = await sendBackgroundMessage({
        type: 'SOFT_NUDGE_EXPIRED',
        payload: { url: expiredUrl },
      });

      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'focusing' ||
        !runtimeState.session ||
        runtimeState.session.id !== expiredSessionId ||
        runtimeState.session.intent !== expiredIntent ||
        isCurrentPagePrivacy ||
        normalizeUrlForCache(window.location.href) !== expiredNormalizedUrl
      ) {
        return;
      }

      if (res.ok && res.data.shouldShowShield) {
        pillOverride = createLocalPillPayload(
          runtimeState.session,
          'off_track',
          currentReason,
        );
        activeIntervention = {
          kind: 'fullscreen_shield',
          url: expiredUrl,
          normalizedUrl: expiredNormalizedUrl,
          intent: runtimeState.session.intent,
          reason: currentReason,
          startedAt: runtimeState.session.startedAt,
          trigger: 'soft_nudge_timeout',
          ...(res.data.canReloadPortal !== undefined
            ? { canReloadPortal: res.data.canReloadPortal }
            : {}),
        };
      } else {
        activeIntervention = { kind: 'none' };
      }

      scheduleUiSync();
    };

    const handleBackToWork = async () => {
      const currentUrl = window.location.href;
      const currentNorm = normalizeUrlForCache(currentUrl);
      const classification = classifyPage(currentUrl, settings.highRiskDomains);
      const mightReloadPortal =
        classification.isPortalHome &&
        classification.homePolicy === 'searchable_portal';

      if (mightReloadPortal && currentNorm) {
        markPortalReloadInSessionStorage(currentNorm);
      }

      const res = await sendBackgroundMessage({
        type: 'BACK_TO_WORK',
        payload: { currentUrl },
      });

      if (res.ok) {
        activeIntervention = { kind: 'none' };
        if (res.data.strategy === 'reload_portal_home') {
          graceCompletedRouteKey = null;
          gentlyFocusPortalSearchBox();
        } else if (mightReloadPortal) {
          clearPortalReloadInSessionStorage();
        }
        scheduleUiSync();
      } else if (mightReloadPortal) {
        clearPortalReloadInSessionStorage();
      }
    };

    const handleWhitelistCurrentPage = async () => {
      const currentUrl = window.location.href;
      const currentTitle = document.title || '';
      const res = await sendBackgroundMessage({
        type: 'WHITELIST_CURRENT_PAGE',
        payload: { url: currentUrl, title: currentTitle },
      });
      if (res.ok) {
        activeIntervention = { kind: 'none' };
        if (res.data.runtimeState.session) {
          pillOverride = createLocalPillPayload(
            res.data.runtimeState.session,
            'on_track',
            '已标记为本次会话正事',
          );
        }
        applyIncomingRuntimeState(res.data.runtimeState);
      }
    };

    const handleSnoozeCurrentPage = async () => {
      const currentUrl = window.location.href;
      const currentReason =
        activeIntervention.kind !== 'none'
          ? activeIntervention.reason
          : pillOverride?.reason;
      const res = await sendBackgroundMessage({
        type: 'SNOOZE_CURRENT_PAGE',
        payload: {
          url: currentUrl,
          durationSec: settings.preferences.snoozeSec,
          ...(currentReason ? { reason: currentReason } : {}),
        },
      });
      if (res.ok) {
        activeIntervention = { kind: 'none' };
        if (res.data.runtimeState.session) {
          pillOverride = createLocalPillPayload(
            res.data.runtimeState.session,
            'on_track',
            '暂停提醒倒计时中',
          );
        }
        applyIncomingRuntimeState(res.data.runtimeState);
      }
    };

    const computeShouldShowStatusPill = (): boolean => {
      if (
        isCurrentPagePrivacy ||
        isFullscreen ||
        wrapUpSession !== null ||
        intentCard.open ||
        activeIntervention.kind === 'fullscreen_shield'
      ) {
        return false;
      }

      const visibilityMode: PillVisibilityMode =
        settings.preferences.pillVisibilityMode ?? 'always_on';
      if (visibilityMode === 'focus_only') {
        return (
          runtimeState.mode === 'focusing' && Boolean(runtimeState.session)
        );
      }

      if (runtimeState.mode === 'focusing') {
        return Boolean(runtimeState.session);
      }
      return runtimeState.mode === 'idle' || runtimeState.mode === 'leisure';
    };

    const computeShouldShowFocusingIntervention = (): boolean =>
      runtimeState.mode === 'focusing' &&
      Boolean(runtimeState.session) &&
      !isCurrentPagePrivacy &&
      wrapUpSession === null &&
      activeIntervention.kind !== 'none';

    const computeShouldShowIntentCard = (): boolean =>
      intentCard.open &&
      !isCurrentPagePrivacy &&
      wrapUpSession === null &&
      activeIntervention.kind !== 'fullscreen_shield';

    const renderReactTree = () => {
      if (!reactRoot) return;

      const suggestions = mergeIntentSuggestions(
        settings.recentIntents,
        settings.presetIntents,
      );

      const showStatusPill = computeShouldShowStatusPill();
      const showFocusingIntervention = computeShouldShowFocusingIntervention();
      const showIntentCard = computeShouldShowIntentCard();

      const activePillCorner: PillCorner =
        settings.preferences.pillCorner ?? 'bottom-right';
      const activePillCollapsed = Boolean(settings.preferences.pillCollapsed);
      const isSwitchShortcut =
        intentCard.source === 'shortcut' &&
        runtimeState.mode === 'focusing' &&
        Boolean(runtimeState.session);
      const intentCardMode = isSwitchShortcut ? 'switch' : 'start';
      const currentPageSuggestion =
        showIntentCard && intentCardMode === 'start'
          ? extractPageIntentSuggestion(document.title)
          : undefined;

      reactRoot.render(
        <React.StrictMode>
          {showStatusPill && (
            <StatusPill
              runtimeState={runtimeState}
              indicator={pillOverride?.indicator ?? 'on_track'}
              reason={pillOverride?.reason}
              corner={activePillCorner}
              cornerRevision={cornerRenderRevision}
              collapsed={activePillCollapsed}
              onCornerChange={handlePillCornerChange}
              onCollapsedChange={handlePillCollapsedChange}
              onOpenIntentCard={handleOpenIntentCardFromPill}
              onSwitchIntent={handleSwitchIntent}
              onCompleteFocus={handleCompleteFocus}
              onCancelFocus={handleCancelFocus}
              onEndLeisureToFocus={handleEndLeisureToFocus}
              onEndLeisureToIdle={handleEndLeisureToIdle}
              onTimerExpired={handleTimerExpired}
            />
          )}
          {showFocusingIntervention &&
            runtimeState.session &&
            activeIntervention.kind === 'soft_nudge' && (
              <SoftNudgeToast
                nudgeKey={`${runtimeState.session.id}::${runtimeState.session.intent}::${activeIntervention.normalizedUrl}`}
                intent={runtimeState.session.intent}
                reason={activeIntervention.reason}
                countdownSec={activeIntervention.countdownSec}
                offsetBelowTopRightPill={
                  showStatusPill && activePillCorner === 'top-right'
                }
                onBackToWork={handleBackToWork}
                onWhitelist={handleWhitelistCurrentPage}
                onExpired={handleSoftNudgeExpired}
                onVisibilityHidden={() => {
                  if (activeIntervention.kind === 'soft_nudge') {
                    activeIntervention = { kind: 'none' };
                    scheduleUiSync();
                  }
                }}
              />
            )}
          {showFocusingIntervention &&
            runtimeState.session &&
            activeIntervention.kind === 'fullscreen_shield' && (
              <FullscreenShield
                intent={runtimeState.session.intent}
                reason={activeIntervention.reason}
                startedAt={runtimeState.session.startedAt}
                endAt={runtimeState.session.endAt}
                trigger={activeIntervention.trigger}
                snoozeSec={settings.preferences.snoozeSec}
                canReloadPortal={activeIntervention.canReloadPortal}
                onTrackRefs={runtimeState.session.onTrackRefs}
                onBackToWork={handleBackToWork}
                onWhitelist={handleWhitelistCurrentPage}
                onSnooze={handleSnoozeCurrentPage}
                onSwitchIntent={handleSwitchIntent}
              />
            )}
          {wrapUpSession !== null && !isCurrentPagePrivacy && (
            <WrapUpModal
              key={wrapUpSession.id}
              session={wrapUpSession}
              onSave={handleSaveWrapUp}
              onSkip={handleSkipWrapUp}
              onClose={handleCloseWrapUp}
            />
          )}
          {showIntentCard && (
            <IntentCard
              source={intentCard.source}
              mode={intentCardMode}
              matchedDomain={intentCard.matchedDomain}
              initialIntent={
                isSwitchShortcut && runtimeState.session
                  ? runtimeState.session.intent
                  : ''
              }
              currentPageSuggestion={currentPageSuggestion}
              suggestions={suggestions}
              onStartFocus={handleStartFocus}
              onSwitchIntent={handleSwitchIntent}
              onStartLeisure={handleStartLeisure}
              onDismiss={handleDismissIntentCard}
              onShortcutToggle={handleShortcutToggle}
            />
          )}
        </React.StrictMode>,
      );
    };

    const computeShouldMount = (): boolean => {
      if (ctx.isInvalid || isCurrentPagePrivacy) return false;

      return (
        computeShouldShowStatusPill() ||
        computeShouldShowFocusingIntervention() ||
        computeShouldShowIntentCard() ||
        (wrapUpSession !== null && !isCurrentPagePrivacy)
      );
    };

    const syncUiMount = async (gen: number) => {
      if (ctx.isInvalid || gen !== mountGeneration) return;

      if (!computeShouldMount()) {
        // QA-18：无需展示 UI 时仅卸载 React 树并脱离 DOM，保留 shadowUi 实例供后续复用
        if (shadowUi && isShadowUiMounted) {
          shadowUi.remove();
          isShadowUiMounted = false;
          reactRoot = null;
        }
        return;
      }

      if (!shadowUi) {
        const createdUi = await createShadowRootUi(ctx, {
          name: 'lock-in-pls-ui',
          position: 'inline',
          anchor: 'html',
          onMount: (shadowContainer) => {
            // 在 React 挂载节点外层兜底拦截输入框、全屏门禁遮罩及收尾弹窗的键盘事件冒泡，杜绝触发宿主页快捷键
            const stopKeyboardPropagation = (event: Event) => {
              if (
                activeIntervention.kind === 'fullscreen_shield' ||
                wrapUpSession !== null ||
                isInputLikeElement(event.target)
              ) {
                event.stopPropagation();
              }
            };
            shadowContainer.addEventListener('keydown', stopKeyboardPropagation);
            shadowContainer.addEventListener('keyup', stopKeyboardPropagation);
            shadowContainer.addEventListener('keypress', stopKeyboardPropagation);

            const mountEl = document.createElement('div');
            mountEl.setAttribute('data-lock-in-pls-root', 'true');
            shadowContainer.append(mountEl);

            const root = ReactDOM.createRoot(mountEl);
            reactRoot = root;
            return {
              root,
              cleanupListeners: () => {
                shadowContainer.removeEventListener(
                  'keydown',
                  stopKeyboardPropagation,
                );
                shadowContainer.removeEventListener(
                  'keyup',
                  stopKeyboardPropagation,
                );
                shadowContainer.removeEventListener(
                  'keypress',
                  stopKeyboardPropagation,
                );
              },
            };
          },
          onRemove: (mounted) => {
            mounted?.cleanupListeners();
            mounted?.root.unmount();
            if (mounted && reactRoot === mounted.root) {
              reactRoot = null;
            }
          },
        });

        // QA-14：异步创建返回后立刻二次检查上下文与挂载条件，若已失效立即销毁放弃挂载，杜绝残留 UI 与定时器
        if (ctx.isInvalid) {
          createdUi.remove();
          isShadowUiMounted = false;
          reactRoot = null;
          return;
        }

        // QA-18：同一文档仅创建一次 shadowUi 实例并缓存复用，避免往 ctx.signal 重复累积 abort 监听器
        shadowUi = createdUi;

        if (gen !== mountGeneration || !computeShouldMount()) {
          createdUi.remove();
          isShadowUiMounted = false;
          reactRoot = null;
          return;
        }
      }

      if (!isShadowUiMounted) {
        shadowUi.mount();
        isShadowUiMounted = true;
      }

      renderReactTree();
    };

    function scheduleUiSync() {
      const gen = ++mountGeneration;
      mountQueue = mountQueue
        .catch(() => undefined)
        .then(() => syncUiMount(gen));
    }

    function applyIncomingRuntimeState(nextState: RuntimeState) {
      const previousMode = runtimeState.mode;
      const previousSessionId = runtimeState.session?.id;
      const previousIntent = runtimeState.session?.intent;
      runtimeState = nextState;

      // 若其他标签页或 Popup 已完成/跳过当前待收尾会话，且非本页刚保存待导出状态，自动收起残留收尾弹窗
      if (wrapUpSession !== null) {
        const currentWrapId = wrapUpSession.id;
        const stillActiveFocus =
          nextState.mode === 'focusing' &&
          nextState.session?.id === currentWrapId;
        const pendingQueue = nextState.pendingWrapUpQueue?.length
          ? nextState.pendingWrapUpQueue
          : nextState.pendingWrapUpSession
            ? [nextState.pendingWrapUpSession]
            : [];
        const stillPendingWrapUp = pendingQueue.some(
          (item) => item.id === currentWrapId,
        );
        const savedLocallyForExport = localSavedWrapUpId === currentWrapId;

        if (!stillActiveFocus && !stillPendingWrapUp && !savedLocallyForExport) {
          wrapUpSession = null;
        }
      }

      // 其他标签页已跳过开机意图询问时，同步收起本页打开的开机询问卡片
      if (
        !nextState.pendingStartupPrompt &&
        intentCard.open &&
        intentCard.source === 'startup'
      ) {
        intentCard = { ...intentCard, open: false };
      }

      // 其他标签页或 Popup 已进入专注/休闲态或已切换意图时，自动关闭当前打开的意图声明卡片
      if (nextState.mode !== 'idle') {
        idlePromptSeq += 1;
        inFlightIdlePromptUrl = null;
        if (intentCard.open) {
          if (
            intentCard.source === 'high_risk_idle' ||
            intentCard.source === 'startup' ||
            intentCard.source === 'pill' ||
            previousMode !== nextState.mode ||
            previousIntent !== nextState.session?.intent
          ) {
            intentCard = { ...intentCard, open: false };
          }
        }
      }

      if (nextState.mode !== 'focusing' || !nextState.session) {
        pillOverride = null;
        activeIntervention = { kind: 'none' };
        checkedRouteKeys.clear();
        stopAllDetection();
        if (isPrivacyUrl(window.location.href, settings.customPrivacyRules)) {
          enterPrivacyPassThrough();
          return;
        }
        isCurrentPagePrivacy = false;
        ensureUrlPollRunning();
        scheduleUiSync();
        return;
      }

      const sessionChanged =
        previousMode !== 'focusing' ||
        previousSessionId !== nextState.session.id ||
        previousIntent !== nextState.session.intent;

      if (sessionChanged) {
        pillOverride = null;
        activeIntervention = { kind: 'none' };
        checkedRouteKeys.clear();
        stopAllDetection();
        // 仅当前台可见标签页或当前交互页立即启动检测；后台非活跃 Tab 留待 onActivated 按需检测
        if (document.visibilityState === 'visible') {
          evaluateFocusingRoute({ trigger: 'state_change' });
        } else {
          isCurrentPagePrivacy = isPrivacyUrl(
            window.location.href,
            settings.customPrivacyRules,
          );
          scheduleUiSync();
        }
        return;
      }

      // 若同一归一化 URL 已在其他标签页被标记为「这页算正事」，自动撤销本页软提醒或遮罩
      if (activeIntervention.kind !== 'none') {
        const targetNorm = activeIntervention.normalizedUrl;
        const nowWhitelisted = nextState.session.whitelistUrls.some(
          (entry) =>
            entry === targetNorm || normalizeUrlForCache(entry) === targetNorm,
        );
        if (nowWhitelisted) {
          activeIntervention = { kind: 'none' };
          pillOverride = createLocalPillPayload(
            nextState.session,
            'on_track',
            '已标记为本次会话正事',
          );
        }
      }

      scheduleUiSync();
    }

    // ======================== 全局事件监听绑定 ========================
    const handleHostUserInput = (event: Event) => {
      if (activeGraceRouteKey === null) return;
      if (isHostSearchOrInputEvent(event)) {
        extendGracePeriodOnUserInput();
      }
    };

    const isIdlePromptBlockedByGate = (): boolean =>
      wrapUpSession !== null || activeIntervention.kind === 'fullscreen_shield';

    const checkAndOpenIdlePrompt = async (
      recheckDepth: number = 0,
    ): Promise<void> => {
      const requestUrl = window.location.href;
      if (
        ctx.isInvalid ||
        runtimeState.mode !== 'idle' ||
        isIdlePromptBlockedByGate() ||
        isCurrentPagePrivacy ||
        isPrivacyUrl(requestUrl, settings.customPrivacyRules)
      ) {
        return;
      }

      if (
        inFlightIdlePromptCount > 0 &&
        inFlightIdlePromptUrl === requestUrl
      ) {
        return;
      }

      const seq = ++idlePromptSeq;
      inFlightIdlePromptCount += 1;
      inFlightIdlePromptUrl = requestUrl;

      let checkRes: Awaited<
        ReturnType<typeof sendBackgroundMessage<'CHECK_IDLE_HIGH_RISK'>>
      >;
      try {
        checkRes = await sendBackgroundMessage({
          type: 'CHECK_IDLE_HIGH_RISK',
          payload: { url: requestUrl },
        });
      } catch {
        return;
      } finally {
        inFlightIdlePromptCount = Math.max(0, inFlightIdlePromptCount - 1);
        if (seq === idlePromptSeq) {
          inFlightIdlePromptUrl = null;
        }
      }

      if (ctx.isInvalid || seq !== idlePromptSeq) {
        return;
      }

      const latestUrl = window.location.href;
      if (isPrivacyUrl(latestUrl, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      // 在途期间又发生了 SPA 跳转且尚未发起新检查：针对当前最新 URL 递归补查一次（带最大深度保护）
      if (latestUrl !== requestUrl) {
        if (
          recheckDepth < MAX_IDLE_PROMPT_RECHECK_DEPTH &&
          runtimeState.mode === 'idle' &&
          !isCurrentPagePrivacy &&
          !intentCard.open &&
          !isIdlePromptBlockedByGate()
        ) {
          await checkAndOpenIdlePrompt(recheckDepth + 1);
        }
        return;
      }

      if (
        !checkRes.ok ||
        runtimeState.mode !== 'idle' ||
        isIdlePromptBlockedByGate() ||
        isCurrentPagePrivacy
      ) {
        return;
      }

      // 保持已有 high_risk_idle 强制门禁优先级不被覆盖
      if (intentCard.open && intentCard.source === 'high_risk_idle') {
        return;
      }

      if (
        checkRes.data.shouldPromptStartup &&
        document.visibilityState === 'visible'
      ) {
        intentCard = {
          open: true,
          source: 'startup',
          matchedDomain: checkRes.data.matchedDomain,
        };
        scheduleUiSync();
        return;
      }

      if (
        checkRes.data.shouldPromptIntent &&
        !(intentCard.open && intentCard.source === 'startup')
      ) {
        intentCard = {
          open: true,
          source: 'high_risk_idle',
          matchedDomain: checkRes.data.matchedDomain,
        };
        scheduleUiSync();
      }
    };

    const handleVisibilityChange = () => {
      lastFeedTickAt = Date.now();
      if (document.visibilityState !== 'visible') {
        // QA-09（PRD §3.3）：切走 Tab（页面不可见）时自动撤回软提醒与倒计时；全屏遮罩保持不撤回
        if (activeIntervention.kind === 'soft_nudge') {
          activeIntervention = { kind: 'none' };
          scheduleUiSync();
        }
        return;
      }
      if (window.location.href !== trackedRawUrl) {
        handleUrlChangeDetected();
        return;
      }
      if (runtimeState.mode === 'focusing' && runtimeState.session) {
        return;
      }
      if (
        !isCurrentPagePrivacy &&
        runtimeState.mode === 'idle' &&
        runtimeState.pendingStartupPrompt &&
        !intentCard.open
      ) {
        void checkAndOpenIdlePrompt();
      }
    };

    const handleFullscreenChange = () => {
      const nextFullscreen = readDocumentIsFullscreen();
      if (nextFullscreen === isFullscreen) {
        return;
      }
      isFullscreen = nextFullscreen;
      scheduleUiSync();
    };

    const handleShortcutCaptureKeyDown = (event: KeyboardEvent) => {
      if (!isToggleFocusShortcut(event)) {
        return;
      }
      // 阻止 macOS 输入框内 Option+Shift+L 产生字符 Ò，并隔绝宿主页监听
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) {
        return;
      }
      handleShortcutToggle();
    };

    window.addEventListener('keydown', handleShortcutCaptureKeyDown, true);
    window.addEventListener('popstate', handleUrlChangeDetected);
    window.addEventListener('hashchange', handleUrlChangeDetected);
    window.addEventListener('yt-navigate-finish', handleUrlChangeDetected);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('focusin', handleHostUserInput, true);
    document.addEventListener('input', handleHostUserInput, true);
    document.addEventListener('keydown', handleHostUserInput, true);
    document.addEventListener('compositionupdate', handleHostUserInput, true);

    // 1. 监听 chrome.storage.onChanged 实时同步多标签页状态与预设/隐私规则列表
    const unsubRuntime = onRuntimeStateChanged((next) => {
      applyIncomingRuntimeState(next);
    });

    const unsubSettings = onUserSettingsChanged((next) => {
      const prevPrivacyRules = settings.customPrivacyRules;
      // 即便本 Tab 当前存在同字段在途写入，也必须先将已确认持久化基线同步为最新存储值，同时保留当前在途乐观展示
      confirmedPillCorner = next.preferences.pillCorner ?? 'bottom-right';
      confirmedPillCollapsed = Boolean(next.preferences.pillCollapsed);
      if (inFlightCornerSeq === 0) {
        cornerRenderRevision += 1;
      }
      settings = {
        ...next,
        preferences: {
          ...next.preferences,
          ...(inFlightCornerSeq > 0
            ? { pillCorner: settings.preferences.pillCorner }
            : {}),
          ...(inFlightCollapsedSeq > 0
            ? { pillCollapsed: settings.preferences.pillCollapsed }
            : {}),
        },
      };

      const nextIsPrivacy = isPrivacyUrl(
        window.location.href,
        next.customPrivacyRules,
      );
      if (nextIsPrivacy) {
        enterPrivacyPassThrough();
        return;
      }

      if (isCurrentPagePrivacy && prevPrivacyRules !== next.customPrivacyRules) {
        isCurrentPagePrivacy = false;
        ensureUrlPollRunning();
        if (
          runtimeState.mode === 'focusing' &&
          runtimeState.session &&
          document.visibilityState === 'visible'
        ) {
          evaluateFocusingRoute({ trigger: 'settings_change' });
          return;
        }
        if (runtimeState.mode === 'idle') {
          void checkAndOpenIdlePrompt();
        }
      }

      if (shouldKeepUrlPollActive()) {
        ensureUrlPollRunning();
      } else {
        clearUrlPoll();
      }

      scheduleUiSync();
    });

    // 2. 监听 Background 主动下发的 UI 指令与导航/切页检测通知
    const handleRuntimeMessage = (
      rawMessage: unknown,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      if (
        typeof rawMessage !== 'object' ||
        rawMessage === null ||
        typeof (rawMessage as { type?: unknown }).type !== 'string'
      ) {
        return;
      }

      const message = rawMessage as ContentUiCommandMessage;

      switch (message.type) {
        case 'UI_SYNC_STATE': {
          applyIncomingRuntimeState(message.payload.runtimeState);
          break;
        }
        case 'UI_OPEN_INTENT_CARD': {
          if (window.location.href !== trackedRawUrl) {
            handleUrlChangeDetected();
          }
          if (
            isCurrentPagePrivacy ||
            isPrivacyUrl(window.location.href, settings.customPrivacyRules)
          ) {
            return;
          }
          if (message.payload.source === 'shortcut') {
            handleShortcutToggle();
            break;
          }
          // 全屏遮罩或收尾弹窗激活期间，不可覆盖当前门禁
          if (
            activeIntervention.kind === 'fullscreen_shield' ||
            wrapUpSession !== null
          ) {
            return;
          }
          if (
            intentCard.open &&
            (intentCard.source === 'high_risk_idle' ||
              (intentCard.source === 'startup' &&
                message.payload.source !== 'high_risk_idle')) &&
            runtimeState.mode === 'idle'
          ) {
            scheduleUiSync();
            return;
          }
          intentCard = {
            open: true,
            source: message.payload.source,
            matchedDomain: message.payload.matchedDomain,
          };
          scheduleUiSync();
          break;
        }
        case 'UI_UPDATE_STATUS_PILL': {
          if (!isCurrentPagePrivacy) {
            pillOverride = message.payload;
            scheduleUiSync();
          }
          break;
        }
        case 'UI_SHOW_SOFT_NUDGE': {
          if (
            runtimeState.mode !== 'focusing' ||
            !runtimeState.session ||
            isCurrentPagePrivacy ||
            isPrivacyUrl(window.location.href, settings.customPrivacyRules)
          ) {
            return;
          }
          const currentNorm = normalizeUrlForCache(window.location.href);
          const targetNorm = normalizeUrlForCache(message.payload.url);
          if (targetNorm && targetNorm !== currentNorm) {
            return;
          }
          pillOverride = createLocalPillPayload(
            runtimeState.session,
            'off_track',
            message.payload.reason,
          );
          if (
            activeIntervention.kind !== 'fullscreen_shield' &&
            document.visibilityState === 'visible'
          ) {
            activeIntervention = {
              kind: 'soft_nudge',
              url: window.location.href,
              normalizedUrl: currentNorm,
              reason: message.payload.reason,
              countdownSec: message.payload.countdownSec,
            };
          }
          scheduleUiSync();
          break;
        }
        case 'UI_SHOW_FULLSCREEN_SHIELD': {
          if (
            isCurrentPagePrivacy ||
            isPrivacyUrl(window.location.href, settings.customPrivacyRules)
          ) {
            return;
          }
          const currentNorm = normalizeUrlForCache(window.location.href);
          const targetNorm = normalizeUrlForCache(message.payload.url);
          if (targetNorm && targetNorm !== currentNorm) {
            return;
          }
          if (runtimeState.session) {
            pillOverride = createLocalPillPayload(
              runtimeState.session,
              'off_track',
              message.payload.reason,
            );
          }
          activeIntervention = {
            kind: 'fullscreen_shield',
            url: window.location.href,
            normalizedUrl: currentNorm,
            intent: message.payload.intent,
            reason: message.payload.reason,
            startedAt: message.payload.startedAt,
            trigger: message.payload.trigger,
            ...(message.payload.canReloadPortal !== undefined
              ? { canReloadPortal: message.payload.canReloadPortal }
              : {}),
          };
          scheduleUiSync();
          break;
        }
        case 'UI_DISMISS_INTERVENTION': {
          if (activeIntervention.kind !== 'none') {
            activeIntervention = { kind: 'none' };
            scheduleUiSync();
          }
          break;
        }
        case 'UI_OPEN_WRAP_UP': {
          if (
            ctx.isInvalid ||
            isCurrentPagePrivacy ||
            isPrivacyUrl(window.location.href, settings.customPrivacyRules)
          ) {
            sendResponse({ delivered: false });
            return false;
          }
          // 若当前标签页刚保存完上一条收尾笔记、正在展示 Stage B Markdown 导出界面，暂不打断导出界面，待用户点击「完成关闭」后自动承接队首下一条
          if (
            wrapUpSession !== null &&
            localSavedWrapUpId === wrapUpSession.id &&
            wrapUpSession.id !== message.payload.session.id
          ) {
            sendResponse({ delivered: false });
            return false;
          }
          activeIntervention = { kind: 'none' };
          pillOverride = null;
          idlePromptSeq += 1;
          inFlightIdlePromptUrl = null;
          intentCard = { ...intentCard, open: false };
          stopAllDetection();
          if (wrapUpSession?.id !== message.payload.session.id) {
            wrapUpSession = message.payload.session;
            localSavedWrapUpId = null;
          }
          scheduleUiSync();
          sendResponse({ delivered: true });
          return false;
        }
        case 'UI_TRIGGER_PAGE_CHECK': {
          if (message.payload.reason === 'history_state_updated') {
            if (window.location.href !== trackedRawUrl) {
              handleUrlChangeDetected();
              return;
            }
            if (
              isPrivacyUrl(window.location.href, settings.customPrivacyRules)
            ) {
              if (!isCurrentPagePrivacy) {
                enterPrivacyPassThrough();
              }
              return;
            }
            if (isCurrentPagePrivacy) {
              isCurrentPagePrivacy = false;
              ensureUrlPollRunning();
              if (runtimeState.mode === 'focusing' && runtimeState.session) {
                evaluateFocusingRoute({ trigger: 'spa_nav' });
              } else {
                scheduleUiSync();
                if (runtimeState.mode === 'idle') {
                  void checkAndOpenIdlePrompt();
                }
              }
            }
            return;
          }
          // reason === 'tab_activated'
          if (window.location.href !== trackedRawUrl) {
            handleUrlChangeDetected();
            return;
          }
          if (runtimeState.mode !== 'focusing' || !runtimeState.session) {
            return;
          }
          evaluateFocusingRoute({ trigger: 'tab_activated' });
          break;
        }
        default:
          break;
      }
    };

    chrome.runtime.onMessage.addListener(handleRuntimeMessage);

    ctx.onInvalidated(() => {
      mountGeneration += 1;
      idlePromptSeq += 1;
      inFlightIdlePromptUrl = null;
      checkedRouteKeys.clear();
      stopAllDetection();
      clearUrlPoll();
      window.removeEventListener('keydown', handleShortcutCaptureKeyDown, true);
      window.removeEventListener('popstate', handleUrlChangeDetected);
      window.removeEventListener('hashchange', handleUrlChangeDetected);
      window.removeEventListener('yt-navigate-finish', handleUrlChangeDetected);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener(
        'webkitfullscreenchange',
        handleFullscreenChange,
      );
      document.removeEventListener('focusin', handleHostUserInput, true);
      document.removeEventListener('input', handleHostUserInput, true);
      document.removeEventListener('keydown', handleHostUserInput, true);
      document.removeEventListener(
        'compositionupdate',
        handleHostUserInput,
        true,
      );
      unsubRuntime();
      unsubSettings();
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
      if (shadowUi) {
        shadowUi.remove();
        shadowUi = null;
        isShadowUiMounted = false;
        reactRoot = null;
      }
    });

    // 3. 初始化：拉取当前全局状态并按模式分流
    void (async () => {
      const stateRes = await sendBackgroundMessage({ type: 'GET_STATE' });
      if (ctx.isInvalid) return;

      if (stateRes.ok) {
        runtimeState = stateRes.data.runtimeState;
        settings = stateRes.data.settings;
        confirmedPillCorner =
          settings.preferences.pillCorner ?? 'bottom-right';
        confirmedPillCollapsed = Boolean(settings.preferences.pillCollapsed);
      }

      // Layer 1 隐私红线前置总开关：命中内置或自定义隐私规则时，无论 always_on 与否均强制零挂载、零正文读取、零检测请求
      if (isPrivacyUrl(window.location.href, settings.customPrivacyRules)) {
        enterPrivacyPassThrough();
        return;
      }

      isCurrentPagePrivacy = false;
      isFullscreen = readDocumentIsFullscreen();

      if (runtimeState.mode === 'focusing' && runtimeState.session) {
        if (document.visibilityState === 'visible') {
          evaluateFocusingRoute({ trigger: 'init' });
        } else {
          ensureUrlPollRunning();
          scheduleUiSync();
        }
        return;
      }

      ensureUrlPollRunning();

      if (runtimeState.mode === 'idle') {
        await checkAndOpenIdlePrompt();
      }

      scheduleUiSync();
    })();
  },
});
