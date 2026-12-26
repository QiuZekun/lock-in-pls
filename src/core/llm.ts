import type { DetectedPageType } from '../types/messages';
import type {
  ApiConfig,
  HighRiskSitePolicy,
  VerdictRecord,
  VerdictStatus,
} from '../types/state';
import { truncateSnippet } from './extractor';
import { sanitizeUrlForLlm } from './url';

/** 单次 AI 语义判定硬超时上限：5 秒（PRD 3.2 Layer 3 & 第 5 节） */
export const LLM_JUDGE_TIMEOUT_MS = 5_000;

/** 一句话中文理由最大字数限制 */
export const MAX_VERDICT_REASON_CHARS = 25;

const VALID_VERDICT_STATUSES = new Set<VerdictStatus>([
  'on_track',
  'off_track',
  'uncertain',
]);

export interface JudgeInput {
  intent: string;
  url: string;
  title: string;
  pageType: DetectedPageType;
  snippet: string;
  homePolicy?: HighRiskSitePolicy;
}

/**
 * 极简可扩展的 AI 语义判定 Provider 接口
 * V1 仅实现 ByokOpenAiProvider（api.mode === 'byok'），为未来托管订阅 Plan 预留无侵入接入点
 */
export interface AiJudgeProvider {
  judge(input: JudgeInput): Promise<VerdictRecord>;
}

export interface ByokProviderOptions {
  timeoutMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export const JUDGE_SYSTEM_PROMPT = `你是专注浏览器扩展 lock-in-pls 的网页语义判定器。请结合用户声明的「当前专注意图」与「当前页面摘要」，判断用户当前浏览的内容是否跑偏。

常规判定口径（普通网页与可搜索门户严格遵循「宁漏勿杀」原则）：
1. "on_track"：直接服务于当前意图，或属于合理的上下游支撑——包括跨站查资料、概念科普、报错排查、查阅 API/技术文档、工具下载页，以及在视频站/社区（如 B 站、YouTube、X、小红书、知乎）观看对应的课程教程或专业讨论。
2. "off_track"：明显与当前意图无关的纯粹娱乐消遣、八卦资讯、搞笑段子、游戏影视娱乐、随机推荐娱乐视频/帖子、无关网购逛街。
3. "uncertain"：普通网页或可搜索门户在页面摘要信息不足、刚加载空白、内容中性，或存在任何合理关联可能时，只要拿不准，必须输出 "uncertain"！

高危短视频流专项口径（当用户信息标注有「高危属性：纯沉浸短视频刷屏流（immersive_feed）」，如 YouTube Shorts、抖音、TikTok 等）：
- 短视频刷屏页面本身文字极少且娱乐成瘾性极高，绝不能仅因文本简短就默认输出 "uncertain" 放行！
- 只有当视频标题或摘要明确与「当前专注意图」直接相关（如明确匹配的专业学习/工作内容）时才判 "on_track"；
- 若为搞笑、猎奇、泛娱乐、颜值才艺、影视切片，或无明确学习/工作关联的内容，应果断输出 "off_track"！

输出格式要求：
必须且仅能输出一行合法 JSON 对象，不要输出 Markdown 代码块或任何额外解释：
{"status":"on_track|off_track|uncertain","reason":"不超过25字的一句话中文理由"}`;

export function buildJudgeUserPrompt(input: JudgeInput): string {
  const safeUrl = sanitizeUrlForLlm(input.url);
  const safeTitle = truncateSnippet(input.title || '（无标题）', 160);
  const safeSnippet = truncateSnippet(input.snippet || '（暂无正文摘要）', 500);
  const safeIntent = truncateSnippet(input.intent, 120);

  return [
    `当前专注意图：${safeIntent}`,
    `页面类型：${input.pageType}`,
    ...(input.homePolicy === 'immersive_feed'
      ? ['高危属性：纯沉浸短视频刷屏流（immersive_feed）']
      : []),
    `页面标题：${safeTitle}`,
    `页面URL：${safeUrl}`,
    `页面文本摘要：${safeSnippet}`,
  ].join('\n');
}

function buildChatCompletionsEndpoint(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/g, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function defaultReasonForStatus(status: VerdictStatus): string {
  switch (status) {
    case 'on_track':
      return '页面内容与当前专注意图相关';
    case 'off_track':
      return '页面内容与当前专注意图无关';
    case 'uncertain':
      return '页面信息不足，默认放行';
  }
}

function clampReason(rawReason: unknown, status: VerdictStatus): string {
  if (typeof rawReason !== 'string') {
    return defaultReasonForStatus(status);
  }
  const normalized = rawReason.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return defaultReasonForStatus(status);
  }
  const chars = Array.from(normalized);
  if (chars.length <= MAX_VERDICT_REASON_CHARS) {
    return normalized;
  }
  return chars.slice(0, MAX_VERDICT_REASON_CHARS).join('').trimEnd();
}

function tryValidateParsedVerdict(
  candidate: unknown,
): { status: VerdictStatus; reason: string } | null {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  const rawStatus =
    typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';

  if (!VALID_VERDICT_STATUSES.has(rawStatus as VerdictStatus)) {
    return null;
  }

  const status = rawStatus as VerdictStatus;
  return {
    status,
    reason: clampReason(record.reason, status),
  };
}

function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return candidates;
}

function stripClosedThinkBlocks(rawContent: string): string {
  return rawContent.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
}

/**
 * 检测剥离成对 <think>...</think> 后是否仍残留未闭合的 <think> 标签
 */
export function hasUnclosedThinkTag(rawContent: string): boolean {
  const withoutClosed = stripClosedThinkBlocks(rawContent);
  return /<think\b[^>]*>/i.test(withoutClosed);
}

function parseCompleteTopLevelVerdict(
  rawContent: string,
): { status: VerdictStatus; reason: string } | null {
  if (hasUnclosedThinkTag(rawContent)) {
    return null;
  }

  const stripped = stripClosedThinkBlocks(rawContent).trim();
  if (!stripped) {
    return null;
  }

  try {
    const direct = tryValidateParsedVerdict(JSON.parse(stripped));
    if (direct) return direct;
  } catch {
    // Try single closed code fence wrapping the top-level JSON
  }

  const fullFenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(stripped);
  if (fullFenceMatch?.[1]) {
    try {
      const parsed = tryValidateParsedVerdict(
        JSON.parse(fullFenceMatch[1].trim()),
      );
      if (parsed) return parsed;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * 容错 JSON 提取器：兼容裸 JSON、```json 代码块包裹、<think> 思考标签及前后解释文本；
 * 若存在未闭合的 <think> 思考段，立即拒绝提取草稿中的 JSON 并返回 null
 */
export function parseJudgeJsonOutput(
  rawContent: string,
): { status: VerdictStatus; reason: string } | null {
  if (hasUnclosedThinkTag(rawContent)) {
    return null;
  }

  const stripped = stripClosedThinkBlocks(rawContent).trim();

  if (!stripped) {
    return null;
  }

  // 1. 直接解析裸 JSON
  try {
    const direct = tryValidateParsedVerdict(JSON.parse(stripped));
    if (direct) return direct;
  } catch {
    // Continue to code-fence & balanced-brace extraction
  }

  // 2. 提取 ```json ... ``` 或 ``` ... ``` 代码块
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let fenceMatch: RegExpExecArray | null = fenceRegex.exec(stripped);
  while (fenceMatch !== null) {
    const inner = fenceMatch[1]?.trim();
    if (inner) {
      try {
        const parsed = tryValidateParsedVerdict(JSON.parse(inner));
        if (parsed) return parsed;
      } catch {
        // Try next block
      }
    }
    fenceMatch = fenceRegex.exec(stripped);
  }

  // 3. 扫描平衡花括号子串（兼容带前后自然语言前缀/后缀的输出）
  for (const snippet of extractBalancedJsonObjects(stripped)) {
    try {
      const parsed = tryValidateParsedVerdict(JSON.parse(snippet));
      if (parsed) return parsed;
    } catch {
      // Ignore invalid brace block
    }
  }

  return null;
}

interface ExtractedMessagePayload {
  hasChoice: boolean;
  content: string | null;
  finishReason?: string;
}

function extractMessageContent(data: unknown): ExtractedMessagePayload {
  if (typeof data !== 'object' || data === null) {
    return { hasChoice: false, content: null };
  }

  const choices = (data as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return { hasChoice: false, content: null };
  }

  const firstChoice = choices[0];
  if (typeof firstChoice !== 'object' || firstChoice === null) {
    return { hasChoice: false, content: null };
  }

  const rawFinishReason = (firstChoice as Record<string, unknown>)
    .finish_reason;
  const finishReason =
    typeof rawFinishReason === 'string' && rawFinishReason.trim().length > 0
      ? rawFinishReason.trim().toLowerCase()
      : undefined;

  const message = (firstChoice as Record<string, unknown>).message;
  if (typeof message !== 'object' || message === null) {
    return {
      hasChoice: true,
      content: null,
      ...(finishReason ? { finishReason } : {}),
    };
  }

  const content = (message as Record<string, unknown>).content;
  if (typeof content === 'string') {
    return {
      hasChoice: true,
      content,
      ...(finishReason ? { finishReason } : {}),
    };
  }

  if (Array.isArray(content)) {
    const parts = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          typeof part === 'object' &&
          part !== null &&
          typeof (part as Record<string, unknown>).text === 'string'
        ) {
          return (part as Record<string, unknown>).text as string;
        }
        return '';
      })
      .filter(Boolean);

    return {
      hasChoice: true,
      content: parts.length > 0 ? parts.join('\n') : null,
      ...(finishReason ? { finishReason } : {}),
    };
  }

  return {
    hasChoice: true,
    content: null,
    ...(finishReason ? { finishReason } : {}),
  };
}

function degradedVerdict(reason: string, judgedAt: number): VerdictRecord {
  return {
    status: 'uncertain',
    reason: clampReason(reason, 'uncertain'),
    judgedAt,
    degraded: true,
  };
}

function formatDegradedHttpReason(status: number): string {
  if (status === 401 || status === 403) {
    return 'API Key 无效或未授权，已放行';
  }
  if (status === 404) {
    return '模型或接口不存在，已默认放行';
  }
  if (status === 429) {
    return '模型请求限流，已默认放行';
  }
  return '检测服务暂不可用，已放行';
}

export class ByokOpenAiProvider implements AiJudgeProvider {
  private readonly api: ApiConfig;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;
  private readonly fetchFn: typeof fetch | undefined;

  constructor(api: ApiConfig, options?: ByokProviderOptions) {
    this.api = api;
    this.timeoutMs = options?.timeoutMs ?? LLM_JUDGE_TIMEOUT_MS;
    this.nowFn = options?.now ?? (() => Date.now());
    this.fetchFn =
      options?.fetchImpl ??
      (typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : undefined);
  }

  async judge(input: JudgeInput): Promise<VerdictRecord> {
    const baseUrl = this.api.baseUrl.trim();
    const apiKey = this.api.apiKey.trim();
    const model = this.api.model.trim();

    if (!apiKey) {
      return degradedVerdict('未配置 API Key，已默认放行', this.nowFn());
    }

    if (!baseUrl || !model) {
      return degradedVerdict('模型配置不完整，已默认放行', this.nowFn());
    }

    let parsedBaseUrl: URL;
    try {
      parsedBaseUrl = new URL(baseUrl);
    } catch {
      return degradedVerdict('接口地址格式无效，已放行', this.nowFn());
    }

    if (
      parsedBaseUrl.protocol !== 'http:' &&
      parsedBaseUrl.protocol !== 'https:'
    ) {
      return degradedVerdict('接口协议无效，已默认放行', this.nowFn());
    }

    if (!this.fetchFn) {
      return degradedVerdict('网络请求不可用，已默认放行', this.nowFn());
    }

    const endpoint = buildChatCompletionsEndpoint(baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 120,
          messages: [
            { role: 'system', content: JUDGE_SYSTEM_PROMPT },
            { role: 'user', content: buildJudgeUserPrompt(input) },
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        return degradedVerdict(
          formatDegradedHttpReason(response.status),
          this.nowFn(),
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch {
        return degradedVerdict('模型返回非 JSON，已默认放行', this.nowFn());
      }

      const { hasChoice, content, finishReason } =
        extractMessageContent(rawBody);
      if (!hasChoice) {
        return degradedVerdict('模型响应结构异常，已放行', this.nowFn());
      }

      if (finishReason === 'length') {
        const completeVerdict =
          content !== null ? parseCompleteTopLevelVerdict(content) : null;
        if (!completeVerdict) {
          return degradedVerdict('模型思考未完成，已默认放行', this.nowFn());
        }
        return {
          status: completeVerdict.status,
          reason: completeVerdict.reason,
          judgedAt: this.nowFn(),
        };
      }

      if (content === null) {
        return degradedVerdict('模型响应结构异常，已放行', this.nowFn());
      }

      if (hasUnclosedThinkTag(content)) {
        return degradedVerdict('模型思考未完成，已默认放行', this.nowFn());
      }

      const parsed = parseJudgeJsonOutput(content);
      if (!parsed) {
        return degradedVerdict('模型返回格式异常，已放行', this.nowFn());
      }

      return {
        status: parsed.status,
        reason: parsed.reason,
        judgedAt: this.nowFn(),
      };
    } catch (error) {
      const isAbort =
        controller.signal.aborted ||
        (error instanceof Error && error.name === 'AbortError');

      if (isAbort) {
        return degradedVerdict('AI 检测超时，已默认放行', this.nowFn());
      }

      return degradedVerdict('网络连接异常，已默认放行', this.nowFn());
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 根据 ApiConfig.mode 创建对应的语义判定客户端（V1 支持 'byok'）
 */
export function createAiJudgeProvider(
  api: ApiConfig,
  options?: ByokProviderOptions,
): AiJudgeProvider {
  if (api.mode === 'byok') {
    return new ByokOpenAiProvider(api, options);
  }
  // 未来接入 'managed_plan' 托管订阅时在此扩展分支，保持 Fail-Open 兜底
  return new ByokOpenAiProvider(api, options);
}
