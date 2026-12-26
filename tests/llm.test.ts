import { describe, expect, it, vi } from 'vitest';
import {
  buildJudgeUserPrompt,
  ByokOpenAiProvider,
  createAiJudgeProvider,
  hasUnclosedThinkTag,
  JUDGE_SYSTEM_PROMPT,
  parseJudgeJsonOutput,
} from '../src/core/llm';
import type { ApiConfig } from '../src/types/state';

const VALID_API: ApiConfig = {
  mode: 'byok',
  baseUrl: 'https://api.openai.com/v1/',
  apiKey: 'sk-live-secret-key-do-not-leak',
  model: 'gpt-4o-mini',
};

describe('Layer 3 BYOK LLM semantic judge client', () => {
  describe('parseJudgeJsonOutput tolerant JSON extractor', () => {
    it('parses bare JSON, ```json code fences, <think> blocks, and prose-wrapped JSON while clamping 25-char reasons', () => {
      expect(
        parseJudgeJsonOutput(
          '{"status":"on_track","reason":"LTspice 收敛报错排查教程"}',
        ),
      ).toEqual({
        status: 'on_track',
        reason: 'LTspice 收敛报错排查教程',
      });

      expect(
        parseJudgeJsonOutput(
          '```json\n{\n  "status": "off_track",\n  "reason": "明星八卦娱乐热搜与当前编程意图无关"\n}\n```',
        ),
      ).toEqual({
        status: 'off_track',
        reason: '明星八卦娱乐热搜与当前编程意图无关',
      });

      expect(
        parseJudgeJsonOutput(
          '<think>用户正在查 React Hooks，页面标题不太明确，按宁漏勿杀原则输出 uncertain</think>\n结果如下：{"status":"uncertain","reason":"摘要较短难以确认关联性，按宁漏勿杀默认放行不打断用户当前阅读"}，完毕。',
        ),
      ).toEqual({
        status: 'uncertain',
        // Clamped to 25 Unicode characters
        reason: '摘要较短难以确认关联性，按宁漏勿杀默认放行不打断用',
      });

      expect(
        Array.from(
          parseJudgeJsonOutput(
            '{"status":"on_track","reason":"这是一段超过二十五个汉字的超长判定理由用来验证截断逻辑是否严格生效"}',
          )!.reason,
        ).length,
      ).toBeLessThanOrEqual(25);

      expect(parseJudgeJsonOutput('{"status":"invalid_enum","reason":"x"}')).toBeNull();
      expect(parseJudgeJsonOutput('完全不是 JSON 文本')).toBeNull();
    });

    it('[QA-05] rejects unclosed <think> blocks even when they contain complete JSON drafts', () => {
      expect(
        hasUnclosedThinkTag(
          '<think>初步判断 {"status":"off_track","reason":"看似无关娱乐"} 仍在考虑上下文',
        ),
      ).toBe(true);
      expect(
        parseJudgeJsonOutput(
          '<think>初步判断 {"status":"off_track","reason":"看似无关娱乐"} 仍在考虑上下文',
        ),
      ).toBeNull();

      // Paired <THINK>...</THINK> followed by a second unclosed <Think> draft must also return null
      expect(
        parseJudgeJsonOutput(
          '<THINK>第一段思考结束</THINK>\n<Think>补充思考草稿 {"status":"off_track","reason":"误判草稿"} 尚未闭合',
        ),
      ).toBeNull();

      expect(
        hasUnclosedThinkTag(
          '<think>思考完毕</think>{"status":"on_track","reason":"电路仿真教程"}',
        ),
      ).toBe(false);
    });
  });

  describe('ByokOpenAiProvider & createAiJudgeProvider', () => {
    it('sends sanitized URL and PRD system prompt, returning structured VerdictRecord', async () => {
      const fixedNow = 1_700_000_050_000;
      const fetchMock = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          expect(String(input)).toBe(
            'https://api.openai.com/v1/chat/completions',
          );
          expect(init?.method).toBe('POST');
          expect(
            (init?.headers as Record<string, string>).Authorization,
          ).toBe(`Bearer ${VALID_API.apiKey}`);

          const parsedBody = JSON.parse(String(init?.body)) as {
            model: string;
            messages: Array<{ role: string; content: string }>;
          };
          expect(parsedBody.model).toBe('gpt-4o-mini');
          expect(parsedBody.messages[0]?.content).toBe(JUDGE_SYSTEM_PROMPT);
          expect(parsedBody.messages[0]?.content).toContain('宁漏勿杀');
          expect(parsedBody.messages[0]?.content).toContain('uncertain');

          // Sensitive query params must be stripped before reaching the LLM
          const userPrompt = parsedBody.messages[1]?.content ?? '';
          expect(userPrompt).toContain('查电路仿真报错');
          expect(userPrompt).toContain('keyword=ltspice');
          expect(userPrompt).not.toContain('secret_token_999');

          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content:
                      '```json\n{"status":"on_track","reason":"搜索 LTspice 仿真收敛资料"}\n```',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      );

      const provider = createAiJudgeProvider(VALID_API, {
        now: () => fixedNow,
        fetchImpl: fetchMock,
      });
      expect(provider).toBeInstanceOf(ByokOpenAiProvider);

      const verdict = await provider.judge({
        intent: '查电路仿真报错',
        url: 'https://search.bilibili.com/all?keyword=ltspice&token=secret_token_999&spm_id_from=333.1007',
        title: 'ltspice - 哔哩哔哩搜索',
        pageType: 'search',
        snippet: 'LTspice Timestep too small 收敛失败常见原因与 GND 接地排查教程',
      });

      expect(verdict).toEqual({
        status: 'on_track',
        reason: '搜索 LTspice 仿真收敛资料',
        judgedAt: fixedNow,
      });
      expect(verdict.degraded).toBeUndefined();
    });

    it('fails open (uncertain + degraded: true) without calling fetch when API Key is missing', async () => {
      const fetchMock = vi.fn();
      const provider = createAiJudgeProvider(
        { ...VALID_API, apiKey: '   ' },
        { now: () => 1_000, fetchImpl: fetchMock },
      );

      const verdict = await provider.judge({
        intent: '写代码',
        url: 'https://example.com',
        title: 'Example',
        pageType: 'content',
        snippet: 'Hello world',
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(verdict.status).toBe('uncertain');
      expect(verdict.degraded).toBe(true);
      expect(verdict.reason).toContain('API Key');
    });

    it('fails open on 5-second AbortController timeout without throwing', async () => {
      vi.useFakeTimers();

      const fetchMock = vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      );

      const provider = createAiJudgeProvider(VALID_API, {
        timeoutMs: 5_000,
        now: () => 2_000,
        fetchImpl: fetchMock,
      });

      const pending = provider.judge({
        intent: '看文档',
        url: 'https://react.dev',
        title: 'React',
        pageType: 'content',
        snippet: 'React documentation',
      });

      await vi.advanceTimersByTimeAsync(5_000);
      const verdict = await pending;
      vi.useRealTimers();

      expect(verdict).toEqual({
        status: 'uncertain',
        reason: 'AI 检测超时，已默认放行',
        judgedAt: 2_000,
        degraded: true,
      });
    });

    it('fails open on HTTP 401/500, network failure, and unparseable JSON output', async () => {
      const makeProvider = (impl: typeof fetch) =>
        createAiJudgeProvider(VALID_API, {
          now: () => 3_000,
          fetchImpl: impl,
        });

      const http401 = await makeProvider(async () =>
        new Response('Unauthorized', { status: 401 }),
      ).judge({
        intent: '查报错',
        url: 'https://stackoverflow.com/q/1',
        title: 'SO',
        pageType: 'content',
        snippet: 'StackOverflow answer',
      });
      expect(http401.status).toBe('uncertain');
      expect(http401.degraded).toBe(true);
      expect(http401.reason).toContain('未授权');
      expect(http401.reason).not.toContain(VALID_API.apiKey);

      const http500 = await makeProvider(async () =>
        new Response('Internal Server Error', { status: 502 }),
      ).judge({
        intent: '查报错',
        url: 'https://stackoverflow.com/q/1',
        title: 'SO',
        pageType: 'content',
        snippet: 'StackOverflow answer',
      });
      expect(http500.status).toBe('uncertain');
      expect(http500.degraded).toBe(true);

      const netErr = await makeProvider(async () => {
        throw new TypeError('Failed to fetch');
      }).judge({
        intent: '查报错',
        url: 'https://stackoverflow.com/q/1',
        title: 'SO',
        pageType: 'content',
        snippet: 'StackOverflow answer',
      });
      expect(netErr).toEqual({
        status: 'uncertain',
        reason: '网络连接异常，已默认放行',
        judgedAt: 3_000,
        degraded: true,
      });

      const badJson = await makeProvider(async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '抱歉，我无法按格式回答' } }],
          }),
          { status: 200 },
        ),
      ).judge({
        intent: '查报错',
        url: 'https://stackoverflow.com/q/1',
        title: 'SO',
        pageType: 'content',
        snippet: 'StackOverflow answer',
      });
      expect(badJson).toEqual({
        status: 'uncertain',
        reason: '模型返回格式异常，已放行',
        judgedAt: 3_000,
        degraded: true,
      });
    });

    it('annotates immersive_feed (YouTube Shorts / Douyin / TikTok) in user prompt and enforces strict anti-entertainment rules in system prompt', async () => {
      expect(JUDGE_SYSTEM_PROMPT).toContain(
        '高危属性：纯沉浸短视频刷屏流（immersive_feed）',
      );
      expect(JUDGE_SYSTEM_PROMPT).toContain('off_track');
      expect(JUDGE_SYSTEM_PROMPT).toContain('宁漏勿杀');

      const immersiveUserPrompt = buildJudgeUserPrompt({
        intent: '看微机原理与雅思听力教程',
        url: 'https://www.youtube.com/shorts/abc123smooth',
        title: 'Ranking smoothest moments - YouTube Shorts',
        pageType: 'feed',
        snippet: 'Ranking smoothest moments | @DailyViralClips | #shorts #funny',
        homePolicy: 'immersive_feed',
      });
      expect(immersiveUserPrompt).toContain(
        '高危属性：纯沉浸短视频刷屏流（immersive_feed）',
      );
      expect(immersiveUserPrompt).toContain('Ranking smoothest moments');

      // Normal searchable_portal or regular pages must NOT carry the immersive_feed high-risk tag
      const portalUserPrompt = buildJudgeUserPrompt({
        intent: '看微机原理与雅思听力教程',
        url: 'https://www.youtube.com/watch?v=lecture123',
        title: 'Microprocessor Architecture Lecture 1',
        pageType: 'content',
        snippet: '8086 bus interface unit and execution unit overview',
        homePolicy: 'searchable_portal',
      });
      expect(portalUserPrompt).not.toContain('immersive_feed');

      const fetchMock = vi.fn(
        async (_input: RequestInfo | URL, init?: RequestInit) => {
          const parsedBody = JSON.parse(String(init?.body)) as {
            messages: Array<{ role: string; content: string }>;
          };
          expect(parsedBody.messages[0]?.content).toContain(
            '纯沉浸短视频刷屏流（immersive_feed）',
          );
          expect(parsedBody.messages[1]?.content).toContain(
            '高危属性：纯沉浸短视频刷屏流（immersive_feed）',
          );

          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content:
                      '{"status":"off_track","reason":"泛娱乐短视频合集与学习意图无关"}',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      );

      const provider = createAiJudgeProvider(VALID_API, {
        now: () => 5_000,
        fetchImpl: fetchMock,
      });
      const verdict = await provider.judge({
        intent: '看微机原理与雅思听力教程',
        url: 'https://www.youtube.com/shorts/abc123smooth',
        title: 'Ranking smoothest moments - YouTube Shorts',
        pageType: 'feed',
        snippet: 'Ranking smoothest moments',
        homePolicy: 'immersive_feed',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(verdict).toEqual({
        status: 'off_track',
        reason: '泛娱乐短视频合集与学习意图无关',
        judgedAt: 5_000,
      });
    });

    it('[QA-05] forces uncertain + degraded: true when finish_reason is length or <think> is unclosed, never mistaking draft JSON for a real verdict', async () => {
      const fixedNow = 1_700_000_099_000;
      const sampleInput = {
        intent: '查 LTspice 电路仿真收敛报错',
        url: 'https://www.bilibili.com/video/BV1ltspice',
        title: 'LTspice 仿真技巧 - 哔哩哔哩',
        pageType: 'content' as const,
        snippet: '讲解 Timestep too small 与 GND 参考节点设置',
      };

      // 1. finish_reason === 'length' with unclosed <think> containing a valid-looking off_track JSON draft
      const truncatedThinkProvider = createAiJudgeProvider(VALID_API, {
        now: () => fixedNow,
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: {
                    role: 'assistant',
                    content:
                      '<think>初步判断 {"status":"off_track","reason":"B站视频疑似娱乐"} 仍在考虑标题中的 LTspice 关键词...',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });

      const truncatedThinkVerdict =
        await truncatedThinkProvider.judge(sampleInput);
      expect(truncatedThinkVerdict).toEqual({
        status: 'uncertain',
        reason: '模型思考未完成，已默认放行',
        judgedAt: fixedNow,
        degraded: true,
      });

      // 2. finish_reason === 'length' with truncated non-top-level prose containing an inline JSON draft
      const truncatedProseProvider = createAiJudgeProvider(VALID_API, {
        now: () => fixedNow,
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: {
                    role: 'assistant',
                    content:
                      '如果只看域名可能误判 {"status":"off_track","reason":"视频娱乐"}，但结合正文应输出 {"status":"on_tra',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });

      expect(await truncatedProseProvider.judge(sampleInput)).toEqual({
        status: 'uncertain',
        reason: '模型思考未完成，已默认放行',
        judgedAt: fixedNow,
        degraded: true,
      });

      // 3. Gateway omits finish_reason (or sends 'stop') on an unclosed <THINK> block with draft JSON -> still degraded: true
      const unclosedWithoutLengthProvider = createAiJudgeProvider(VALID_API, {
        now: () => fixedNow,
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    role: 'assistant',
                    content:
                      '<THINK>草稿 {"status":"off_track","reason":"不应生效"} 流中断',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });

      expect(await unclosedWithoutLengthProvider.judge(sampleInput)).toEqual({
        status: 'uncertain',
        reason: '模型思考未完成，已默认放行',
        judgedAt: fixedNow,
        degraded: true,
      });

      // 4. Closed <think>...</think> + complete top-level JSON even if finish_reason === 'length' at exact final brace -> valid verdict
      const completeAtLimitProvider = createAiJudgeProvider(VALID_API, {
        now: () => fixedNow,
        fetchImpl: vi.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  finish_reason: 'length',
                  message: {
                    role: 'assistant',
                    content:
                      '<think>确认是教程</think>\n{"status":"on_track","reason":"LTspice 仿真收敛排查教程"}',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      });

      expect(await completeAtLimitProvider.judge(sampleInput)).toEqual({
        status: 'on_track',
        reason: 'LTspice 仿真收敛排查教程',
        judgedAt: fixedNow,
      });
    });
  });
});
