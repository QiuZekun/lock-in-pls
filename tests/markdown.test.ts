import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_FILENAME_KEYWORD_LENGTH,
  buildMarkdownFilename,
  copyMarkdownToClipboard,
  downloadMarkdownFile,
  formatSessionLogMarkdown,
} from '../src/core/markdown';
import type { SessionLog } from '../src/types/state';

function makeLocalTimestamp(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

describe('Phase 4 Obsidian Markdown formatter & export utilities', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('formatSessionLogMarkdown', () => {
    it('formats full SessionLog into clean PRD 3.4 Obsidian Markdown using local YYYY-MM-DD HH:mm', () => {
      const endedAt = makeLocalTimestamp(2026, 12, 21, 16, 30);
      const startedAt = endedAt - 28 * 60_000;

      const log: SessionLog = {
        id: 'sess-ltspice-1',
        intent: '查电路仿真报错',
        startedAt,
        endedAt,
        durationMin: 28,
        takeaway:
          'LTspice 报错 timestep too small 是因为缺少接地参考点，补 GND 后收敛正常。',
        refs: [
          {
            title: 'LTspice Timestep Too Small 解决方法 - 电子工程论坛',
            url: 'https://example.com/ltspice-fix',
          },
          {
            title: '电路仿真收敛性调试教程 - Bilibili',
            url: 'https://www.bilibili.com/video/BV1xxxxxx',
          },
        ],
        nudgeCount: 1,
      };

      expect(formatSessionLogMarkdown(log)).toBe(
        [
          '### 2026-12-21 16:30 | 查电路仿真报错（28 分钟）',
          '',
          '**结论**：LTspice 报错 timestep too small 是因为缺少接地参考点，补 GND 后收敛正常。',
          '',
          '**参考链接**：',
          '- [LTspice Timestep Too Small 解决方法 - 电子工程论坛](https://example.com/ltspice-fix)',
          '- [电路仿真收敛性调试教程 - Bilibili](https://www.bilibili.com/video/BV1xxxxxx)',
        ].join('\n'),
      );
    });

    it('omits **结论** when takeaway is empty/whitespace and omits **参考链接** when refs is empty', () => {
      const endedAt = makeLocalTimestamp(2026, 5, 9, 9, 5);
      const baseLog: SessionLog = {
        id: 'sess-2',
        intent: '阅读 React 19 文档',
        startedAt: endedAt - 15 * 60_000,
        endedAt,
        durationMin: 15,
        takeaway: '   \n  ',
        refs: [
          {
            title: 'React 19 Upgrade Guide',
            url: 'https://react.dev/blog/2024/04/25/react-19-upgrade-guide',
          },
        ],
        nudgeCount: 0,
      };

      // 1. Empty takeaway + non-empty refs
      expect(formatSessionLogMarkdown(baseLog)).toBe(
        [
          '### 2026-05-09 09:05 | 阅读 React 19 文档（15 分钟）',
          '',
          '**参考链接**：',
          '- [React 19 Upgrade Guide](https://react.dev/blog/2024/04/25/react-19-upgrade-guide)',
        ].join('\n'),
      );

      // 2. Non-empty takeaway + empty refs
      expect(
        formatSessionLogMarkdown({
          ...baseLog,
          takeaway: 'useActionState 替代了旧的 useFormState。',
          refs: [],
        }),
      ).toBe(
        [
          '### 2026-05-09 09:05 | 阅读 React 19 文档（15 分钟）',
          '',
          '**结论**：useActionState 替代了旧的 useFormState。',
        ].join('\n'),
      );

      // 3. Both takeaway and refs empty -> single heading line without trailing blank lines
      expect(
        formatSessionLogMarkdown({
          ...baseLog,
          takeaway: '',
          refs: [],
        }),
      ).toBe('### 2026-05-09 09:05 | 阅读 React 19 文档（15 分钟）');
    });

    it('escapes brackets, backslashes, and newlines in link titles and encodes parentheses/spaces in URLs', () => {
      const endedAt = makeLocalTimestamp(2026, 12, 25, 20, 15);
      const log: SessionLog = {
        id: 'sess-escape',
        intent: '排查\n多行意图\t标题',
        startedAt: endedAt - 10 * 60_000,
        endedAt,
        durationMin: 10,
        takeaway: '第一行结论\r\n第二行补充',
        refs: [
          {
            title: '【官方】[BugFix] Timestep\n异常 & C:\\temp\\log [已解决]',
            url: 'https://en.wikipedia.org/wiki/SPICE_(software)?q=a b',
          },
          {
            title: '   ',
            url: 'https://example.com/untitled',
          },
        ],
        nudgeCount: 0,
      };

      expect(formatSessionLogMarkdown(log)).toBe(
        [
          '### 2026-12-25 20:15 | 排查 多行意图 标题（10 分钟）',
          '',
          '**结论**：第一行结论 第二行补充',
          '',
          '**参考链接**：',
          '- [【官方】\\[BugFix\\] Timestep 异常 & C:\\\\temp\\\\log \\[已解决\\]](https://en.wikipedia.org/wiki/SPICE_%28software%29?q=a%20b)',
          '- [https://example.com/untitled](https://example.com/untitled)',
        ].join('\n'),
      );
    });
  });

  describe('buildMarkdownFilename', () => {
    it('sanitizes illegal filesystem characters and collapses whitespace/hyphens', () => {
      const endedAt = makeLocalTimestamp(2026, 12, 21, 16, 30);
      const log: SessionLog = {
        id: 'sess-file-1',
        intent: '  查 React / Vite: 报错 * 排查? "SSR" <Hydration> | 指南\\v2  ',
        startedAt: endedAt - 20 * 60_000,
        endedAt,
        durationMin: 20,
        takeaway: '',
        refs: [],
        nudgeCount: 0,
      };

      const filename = buildMarkdownFilename(log);
      expect(filename).toMatch(/^2026-12-21-.+\.md$/);
      expect(filename).not.toMatch(/[/\\:*?"<>|]/);
      expect(filename).toBe('2026-12-21-查-React-Vite-报错-排查-SSR-Hydrati.md');
    });

    it('truncates long intent keywords to at most 30 characters and falls back cleanly when intent has only symbols', () => {
      const endedAt = makeLocalTimestamp(2026, 7, 4, 14, 0);
      const longIntent = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥超长意图测试';

      const filename = buildMarkdownFilename({
        id: 'sess-long',
        intent: longIntent,
        startedAt: endedAt,
        endedAt,
        durationMin: 30,
        takeaway: '',
        refs: [],
        nudgeCount: 0,
      });

      const keywordPart = filename
        .replace(/^2026-07-04-/, '')
        .replace(/\.md$/, '');
      expect(Array.from(keywordPart).length).toBe(MAX_FILENAME_KEYWORD_LENGTH);
      expect(keywordPart).toBe(
        '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉',
      );

      const fallbackFilename = buildMarkdownFilename({
        id: 'sess-symbols',
        intent: '///:***???<<<>>>|||...',
        startedAt: endedAt,
        endedAt,
        durationMin: 5,
        takeaway: '',
        refs: [],
        nudgeCount: 0,
      });
      expect(fallbackFilename).toBe('2026-07-04-专注记录.md');
    });
  });

  describe('copyMarkdownToClipboard & downloadMarkdownFile', () => {
    it('uses navigator.clipboard.writeText first and falls back to hidden textarea + execCommand("copy")', async () => {
      const writeTextMock = vi.fn(async () => undefined);
      vi.stubGlobal('navigator', {
        clipboard: { writeText: writeTextMock },
      });

      await expect(copyMarkdownToClipboard('### 标题')).resolves.toBe(true);
      expect(writeTextMock).toHaveBeenCalledWith('### 标题');

      // Simulate clipboard permission rejection inside Shadow DOM -> falls back to execCommand('copy')
      const failingWriteText = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      vi.stubGlobal('navigator', {
        clipboard: { writeText: failingWriteText },
      });

      const appendedNodes: unknown[] = [];
      let removedTextarea = false;
      const focusMock = vi.fn();
      const selectMock = vi.fn();
      const setSelectionRangeMock = vi.fn();

      const fakeTextarea = {
        value: '',
        style: {} as Record<string, string>,
        setAttribute: vi.fn(),
        focus: focusMock,
        select: selectMock,
        setSelectionRange: setSelectionRangeMock,
        remove: vi.fn(() => {
          removedTextarea = true;
        }),
      };

      const execCommandMock = vi.fn(() => true);
      vi.stubGlobal('document', {
        activeElement: null,
        body: {
          appendChild: vi.fn((node: unknown) => {
            appendedNodes.push(node);
          }),
        },
        createElement: vi.fn((tag: string) => {
          expect(tag).toBe('textarea');
          return fakeTextarea;
        }),
        execCommand: execCommandMock,
      });

      await expect(copyMarkdownToClipboard('**结论**：兜底复制')).resolves.toBe(
        true,
      );
      expect(failingWriteText).toHaveBeenCalledOnce();
      expect(appendedNodes).toHaveLength(1);
      expect(fakeTextarea.value).toBe('**结论**：兜底复制');
      expect(selectMock).toHaveBeenCalledOnce();
      expect(execCommandMock).toHaveBeenCalledWith('copy');
      expect(removedTextarea).toBe(true);
    });

    it('creates a UTF-8 markdown Blob, clicks a download anchor, and revokes Object URL', () => {
      vi.useFakeTimers();

      let capturedBlob: Blob | undefined;
      const createObjectURLMock = vi.fn((blob: Blob) => {
        capturedBlob = blob;
        return 'blob:chrome-extension://lock-in-pls/mock-id';
      });
      const revokeObjectURLMock = vi.fn();

      vi.stubGlobal('URL', {
        createObjectURL: createObjectURLMock,
        revokeObjectURL: revokeObjectURLMock,
      });

      const clickMock = vi.fn();
      const removeMock = vi.fn();
      const fakeAnchor = {
        href: '',
        download: '',
        rel: '',
        style: {} as Record<string, string>,
        click: clickMock,
        remove: removeMock,
      };

      vi.stubGlobal('document', {
        body: {
          appendChild: vi.fn(),
        },
        createElement: vi.fn((tag: string) => {
          expect(tag).toBe('a');
          return fakeAnchor;
        }),
      });

      downloadMarkdownFile('### 2026-12-21 笔记', '2026-12-21-查报错.md');

      expect(createObjectURLMock).toHaveBeenCalledOnce();
      expect(capturedBlob?.type).toBe('text/markdown;charset=utf-8');
      expect(fakeAnchor.href).toBe('blob:chrome-extension://lock-in-pls/mock-id');
      expect(fakeAnchor.download).toBe('2026-12-21-查报错.md');
      expect(clickMock).toHaveBeenCalledOnce();
      expect(removeMock).toHaveBeenCalledOnce();

      vi.runAllTimers();
      expect(revokeObjectURLMock).toHaveBeenCalledWith(
        'blob:chrome-extension://lock-in-pls/mock-id',
      );
    });
  });
});
