import { describe, expect, it } from 'vitest';
import { extractPageIntentSuggestion } from '../src/core/page-title';
import { extractPageIntentSuggestion as extractFromUrlModule } from '../src/core/url';

describe('extractPageIntentSuggestion pure local document.title cleaner', () => {
  it('re-exports extractPageIntentSuggestion from src/core/url as well', () => {
    expect(extractFromUrlModule).toBe(extractPageIntentSuggestion);
  });

  it('strips common brand suffixes across YouTube, Bilibili, Moodle, GitHub, Google, X, Zhihu, and Xiaohongshu', () => {
    expect(
      extractPageIntentSuggestion('CS101 Week 5 Lecture Slides | Moodle'),
    ).toBe('CS101 Week 5 Lecture Slides');

    expect(
      extractPageIntentSuggestion('EE202 Signals Lab 3 - Moodle'),
    ).toBe('EE202 Signals Lab 3');

    expect(
      extractPageIntentSuggestion('LTspice 收敛报错排查教程 - YouTube'),
    ).toBe('LTspice 收敛报错排查教程');

    expect(
      extractPageIntentSuggestion('(3) 运放稳定性波特图分析 - YouTube'),
    ).toBe('运放稳定性波特图分析');

    expect(
      extractPageIntentSuggestion('模电期末复习串讲_哔哩哔哩_bilibili'),
    ).toBe('模电期末复习串讲');

    expect(
      extractPageIntentSuggestion('深入理解传输线阻抗匹配_哔哩哔哩'),
    ).toBe('深入理解传输线阻抗匹配');

    expect(
      extractPageIntentSuggestion('Fix shadow root event leak · GitHub'),
    ).toBe('Fix shadow root event leak');

    expect(
      extractPageIntentSuggestion('wxt-dev/wxt: Next-gen Web Extension - GitHub'),
    ).toBe('wxt-dev/wxt: Next-gen Web…');

    expect(
      extractPageIntentSuggestion('chrome mv3 alarms api - Google 搜索'),
    ).toBe('chrome mv3 alarms api');

    expect(
      extractPageIntentSuggestion('react 19 useLayoutEffect - Google Search'),
    ).toBe('react 19 useLayoutEffect');

    expect(
      extractPageIntentSuggestion('Vite 8 Beta 发布说明 / X'),
    ).toBe('Vite 8 Beta 发布说明');

    expect(
      extractPageIntentSuggestion('(12 条消息) 如何系统学习嵌入式开发？ - 知乎'),
    ).toBe('如何系统学习嵌入式开发？');

    expect(
      extractPageIntentSuggestion('文献阅读与 Obsidian 笔记流 - 小红书'),
    ).toBe('文献阅读与 Obsidian 笔记流');
  });

  it('preserves legitimate words ending in X or hyphenated package names without over-stripping', () => {
    expect(extractPageIntentSuggestion('Mac OS X 内核架构笔记')).toBe(
      'Mac OS X 内核架构笔记',
    );
    expect(extractPageIntentSuggestion('SpaceX Model-X 气动分析')).toBe(
      'SpaceX Model-X 气动分析',
    );
    expect(extractPageIntentSuggestion('react-youtube 组件参数配置')).toBe(
      'react-youtube 组件参数配置',
    );
    expect(extractPageIntentSuggestion('Next.js')).toBe('Next.js');
    expect(extractPageIntentSuggestion('Vue.js')).toBe('Vue.js');
  });

  it('collapses redundant whitespace and gracefully truncates long titles within 28 characters', () => {
    expect(
      extractPageIntentSuggestion('  看\tMoodle\n\n第  5  周课件  |  Moodle '),
    ).toBe('看 Moodle 第 5 周课件');

    const longCjk = extractPageIntentSuggestion(
      '深入理解现代浏览器渲染流水线与合成器线程调度机制全解析教程指南_哔哩哔哩_bilibili',
    );
    expect(longCjk).toBeDefined();
    expect(longCjk!.length).toBeLessThanOrEqual(28);
    expect(longCjk!.endsWith('…')).toBe(true);

    const longEnglish = extractPageIntentSuggestion(
      'Understanding Modern Browser Compositor Thread Scheduling - YouTube',
    );
    expect(longEnglish).toBeDefined();
    expect(longEnglish!.length).toBeLessThanOrEqual(28);
    expect(longEnglish!.endsWith('…')).toBe(true);

    // Surrogate pairs (emoji) near truncation boundary must never produce lone surrogates
    const emojiBoundary = extractPageIntentSuggestion(
      `${'甲'.repeat(26)}🔥乙丙丁 - YouTube`,
    );
    expect(emojiBoundary).toBeDefined();
    expect(emojiBoundary!.length).toBeLessThanOrEqual(28);
    expect(emojiBoundary).toBe(`${'甲'.repeat(26)}…`);
  });

  it('returns undefined for empty strings, short meaningless titles (< 2 chars), and pure URLs or bare domains', () => {
    expect(extractPageIntentSuggestion('')).toBeUndefined();
    expect(extractPageIntentSuggestion('   \n\t  ')).toBeUndefined();
    expect(extractPageIntentSuggestion(' - YouTube')).toBeUndefined();
    expect(extractPageIntentSuggestion('X')).toBeUndefined();
    expect(extractPageIntentSuggestion('?')).toBeUndefined();
    expect(extractPageIntentSuggestion('---')).toBeUndefined();

    // Pure URLs and bare domains
    expect(
      extractPageIntentSuggestion('https://www.bilibili.com/video/BV1xx411c7mD'),
    ).toBeUndefined();
    expect(
      extractPageIntentSuggestion('http://localhost:3000/dashboard'),
    ).toBeUndefined();
    expect(extractPageIntentSuggestion('localhost:5173')).toBeUndefined();
    expect(extractPageIntentSuggestion('127.0.0.1:8080/api')).toBeUndefined();
    expect(extractPageIntentSuggestion('about:blank')).toBeUndefined();
    expect(extractPageIntentSuggestion('www.youtube.com')).toBeUndefined();
    expect(extractPageIntentSuggestion('bilibili.com')).toBeUndefined();
    expect(extractPageIntentSuggestion('moodle.hku.hk')).toBeUndefined();
    expect(
      extractPageIntentSuggestion('github.com/wxt-dev/wxt/issues/12'),
    ).toBeUndefined();
  });

  it('[M2-06] strips full-width bracket and space-free leading unread badges only when valid title content follows, preserving "(1)" and "CS(101)"', () => {
    expect(extractPageIntentSuggestion('(3)课件')).toBe('课件');
    expect(extractPageIntentSuggestion('（3） 课件')).toBe('课件');
    expect(extractPageIntentSuggestion('（12+）课件')).toBe('课件');
    expect(extractPageIntentSuggestion('(12+)课件')).toBe('课件');
    expect(
      extractPageIntentSuggestion('（99+） 模电期末复习串讲_哔哩哔哩'),
    ).toBe('模电期末复习串讲');
    expect(
      extractPageIntentSuggestion('（12 条消息）嵌入式学习路线 - 知乎'),
    ).toBe('嵌入式学习路线');

    // Must NOT strip when no valid title content follows, and must NOT damage legitimate strings
    expect(extractPageIntentSuggestion('(1)')).toBe('(1)');
    expect(extractPageIntentSuggestion('（1）')).toBe('（1）');
    expect(extractPageIntentSuggestion('CS(101)')).toBe('CS(101)');
    expect(extractPageIntentSuggestion('CS（101）')).toBe('CS（101）');
    expect(extractPageIntentSuggestion('(2026)期末真题解析')).toBe(
      '(2026)期末真题解析',
    );
  });
});
