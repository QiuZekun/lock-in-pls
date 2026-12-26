import { describe, expect, it } from 'vitest';
import {
  extractPageSnippet,
  extractViewportSnippet,
  extractYoutubeShortsActiveTitle,
} from '../src/core/extractor';

interface MockRect {
  top: number;
  bottom: number;
  left?: number;
  right?: number;
  width?: number;
  height?: number;
}

interface MockNodeInit {
  tag?: string;
  id?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  style?: Partial<CSSStyleDeclaration>;
  rect?: MockRect;
  children?: Array<MockElement | MockText>;
}

class MockText {
  readonly nodeType = 3;
  readonly nodeValue: string;
  parentElement: MockElement | null = null;

  constructor(text: string) {
    this.nodeValue = text;
  }
}

class MockElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly id: string;
  readonly style: Record<string, string>;
  readonly attrs: Map<string, string>;
  readonly childNodes: Array<MockElement | MockText> = [];
  parentElement: MockElement | null = null;
  private readonly rect: DOMRect;
  private readonly classSet: Set<string>;

  readonly classList = {
    contains: (cls: string) => this.classSet.has(cls),
  };

  constructor(init: MockNodeInit) {
    this.tagName = (init.tag ?? 'DIV').toUpperCase();
    this.id = init.id ?? '';
    this.classSet = new Set(init.classes ?? []);
    this.attrs = new Map(Object.entries(init.attrs ?? {}));
    this.style = {
      display: init.style?.display ?? '',
      visibility: init.style?.visibility ?? '',
      opacity: init.style?.opacity ?? '',
      position: init.style?.position ?? '',
    };

    const top = init.rect?.top ?? 10;
    const bottom = init.rect?.bottom ?? 60;
    const left = init.rect?.left ?? 10;
    const right = init.rect?.right ?? 600;
    this.rect = {
      top,
      bottom,
      left,
      right,
      width: init.rect?.width ?? Math.max(0, right - left),
      height: init.rect?.height ?? Math.max(0, bottom - top),
      x: left,
      y: top,
      toJSON: () => ({}),
    };

    for (const child of init.children ?? []) {
      child.parentElement = this;
      this.childNodes.push(child);
    }
  }

  hasAttribute(name: string): boolean {
    if (name === 'class') {
      return this.classSet.size > 0 || this.attrs.has('class');
    }
    return this.attrs.has(name);
  }

  getAttribute(name: string): string | null {
    if (name === 'class' && !this.attrs.has('class') && this.classSet.size > 0) {
      return Array.from(this.classSet).join(' ');
    }
    return this.attrs.get(name) ?? null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const tokens = selector.trim().split(/\s+/).filter(Boolean);
    return queryDescendantChain(this, tokens);
  }

  querySelector(selector: string): MockElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  getBoundingClientRect(): DOMRect {
    return this.rect;
  }

  contains(target: unknown): boolean {
    if (target === this) return true;
    for (const child of this.childNodes) {
      if (child === target) return true;
      if (child instanceof MockElement && child.contains(target)) {
        return true;
      }
    }
    return false;
  }
}

function el(init: MockNodeInit): MockElement {
  return new MockElement(init);
}

function txt(value: string): MockText {
  return new MockText(value);
}

function matchesSimpleToken(node: MockElement, token: string): boolean {
  if (token.startsWith('#')) {
    return node.id === token.slice(1);
  }
  if (token.startsWith('.')) {
    return node.classList.contains(token.slice(1));
  }
  const attrMatch =
    /^([a-z0-9_-]+)?\[([a-z0-9_-]+)(?:(\*=|=)"([^"]*)")?\]$/i.exec(token);
  if (attrMatch) {
    const [, tagPart, attrName, attrOp, attrVal] = attrMatch;
    if (tagPart && node.tagName !== tagPart.toUpperCase()) return false;
    if (!attrName || !node.hasAttribute(attrName)) return false;
    if (attrOp === undefined || attrVal === undefined) return true;
    const actual = node.getAttribute(attrName) ?? '';
    return attrOp === '*=' ? actual.includes(attrVal) : actual === attrVal;
  }
  const tagClass = /^([a-z0-9_-]+)\.([a-z0-9_-]+)$/i.exec(token);
  if (tagClass) {
    return (
      node.tagName === tagClass[1]?.toUpperCase() &&
      node.classList.contains(tagClass[2] ?? '')
    );
  }
  return node.tagName === token.toUpperCase();
}

function queryDescendantChain(
  root: MockElement,
  tokens: string[],
): MockElement[] {
  let currentPool: MockElement[] = [root];

  for (const token of tokens) {
    const nextPool: MockElement[] = [];
    const collect = (parent: MockElement) => {
      for (const child of parent.childNodes) {
        if (child instanceof MockElement) {
          if (matchesSimpleToken(child, token) && !nextPool.includes(child)) {
            nextPool.push(child);
          }
          collect(child);
        }
      }
    };
    for (const start of currentPool) {
      collect(start);
    }
    currentPool = nextPool;
    if (currentPool.length === 0) break;
  }

  return currentPool;
}

function createMockDocAndWin(body: MockElement, innerHeight = 800) {
  const win = {
    innerHeight,
    innerWidth: 1280,
    getComputedStyle: (target: MockElement) => ({
      display: target.style.display || 'block',
      visibility: target.style.visibility || 'visible',
      opacity: target.style.opacity || '1',
      position: target.style.position || 'static',
    }),
  } as unknown as Window;

  const queryAll = (selector: string): MockElement[] => {
    const tokens = selector.trim().split(/\s+/).filter(Boolean);
    return queryDescendantChain(body, tokens);
  };

  const doc = {
    body,
    documentElement: body,
    defaultView: win,
    querySelectorAll: (selector: string) => queryAll(selector),
    querySelector: (selector: string) => queryAll(selector)[0] ?? null,
  } as unknown as Document;

  return { doc, win };
}

describe('DOM page & viewport snippet extractors (src/core/extractor.ts)', () => {
  it('extracts Bilibili video title/desc/tags while ignoring right-sidebar entertainment recommendations', () => {
    const body = el({
      tag: 'BODY',
      children: [
        el({
          tag: 'DIV',
          classes: ['left-container'],
          children: [
            el({
              tag: 'H1',
              classes: ['video-title'],
              children: [txt('LTspice 电路仿真收敛报错 Timestep too small 排查')],
            }),
            el({
              tag: 'DIV',
              classes: ['video-desc-container'],
              children: [txt('本视频讲解运放仿真缺少 GND 参考节点与寄生电容设置技巧。')],
            }),
            el({
              tag: 'DIV',
              classes: ['tag-panel'],
              children: [txt('硬件设计 模拟电路 SPICE')],
            }),
          ],
        }),
        el({
          tag: 'DIV',
          id: 'reco_list',
          classes: ['recommend-list-v1'],
          children: [
            txt('【搞笑综艺】笑到肚子疼的名场面合集 千万播放娱乐八卦'),
          ],
        }),
      ],
    });

    const { doc } = createMockDocAndWin(body);
    const snippet = extractPageSnippet(
      doc,
      'https://www.bilibili.com/video/BV1xx411c7mD',
    );

    expect(snippet).toContain('LTspice 电路仿真收敛报错');
    expect(snippet).toContain('GND 参考节点');
    expect(snippet).toContain('SPICE');
    expect(snippet).not.toContain('搞笑综艺');
  });

  it('extracts YouTube, X/Twitter, and Xiaohongshu primary content while skipping recommendation sidebars', () => {
    // 1. YouTube watch page
    const ytBody = el({
      tag: 'BODY',
      children: [
        el({
          tag: 'YTD-WATCH-METADATA',
          children: [
            el({ tag: 'H1', children: [txt('Op-Amp Stability & Spice Simulation Tutorial')] }),
          ],
        }),
        el({
          tag: 'DIV',
          id: 'description-inline-expander',
          children: [txt('Phase margin analysis and loop gain testbench in LTspice.')],
        }),
        el({
          tag: 'DIV',
          id: 'related',
          children: [txt('Top 10 Funniest Cat Fails Compilation 2026')],
        }),
      ],
    });
    const ytSnippet = extractPageSnippet(
      createMockDocAndWin(ytBody).doc,
      'https://www.youtube.com/watch?v=abc123xyz',
    );
    expect(ytSnippet).toContain('Op-Amp Stability');
    expect(ytSnippet).toContain('Phase margin analysis');
    expect(ytSnippet).not.toContain('Funniest Cat Fails');

    // 2. X / Twitter status page
    const xBody = el({
      tag: 'BODY',
      children: [
        el({
          tag: 'ARTICLE',
          attrs: { 'data-testid': 'tweet' },
          children: [
            el({
              tag: 'DIV',
              attrs: { 'data-testid': 'tweetText' },
              children: [txt('WXT 0.21 ships native Vite 8 support for MV3 Shadow DOM UI.')],
            }),
          ],
        }),
        el({
          tag: 'DIV',
          attrs: { 'data-testid': 'sidebarColumn' },
          children: [txt('Trending Celebrity Drama & Gossip')],
        }),
      ],
    });
    const xSnippet = extractPageSnippet(
      createMockDocAndWin(xBody).doc,
      'https://x.com/wxt_dev/status/18999999999',
    );
    expect(xSnippet).toContain('WXT 0.21 ships native Vite 8');
    expect(xSnippet).not.toContain('Celebrity Drama');

    // 3. Xiaohongshu note detail page
    const xhsBody = el({
      tag: 'BODY',
      children: [
        el({
          tag: 'DIV',
          id: 'detail-title',
          children: [txt('硬件工程师必备：LTspice 收敛报错排查笔记')],
        }),
        el({
          tag: 'DIV',
          id: 'detail-desc',
          children: [txt('整理了浮空节点、理想开关步长过小等 5 种常见收敛报错修复方法。')],
        }),
      ],
    });
    const xhsSnippet = extractPageSnippet(
      createMockDocAndWin(xhsBody).doc,
      'https://www.xiaohongshu.com/explore/6642a1c0000000001e034abc',
    );
    expect(xhsSnippet).toContain('硬件工程师必备');
    expect(xhsSnippet).toContain('浮空节点');
  });

  it('filters noise tags, hidden elements, and lock-in-pls-ui in general fallback and truncates to maxChars', () => {
    const longParagraph = 'TypeScript 编译器类型推导原理详解。'.repeat(30);
    const body = el({
      tag: 'BODY',
      children: [
        el({ tag: 'NAV', children: [txt('顶部全站导航菜单')] }),
        el({ tag: 'SCRIPT', children: [txt('window.__SECRET__ = 123;')] }),
        el({
          tag: 'ARTICLE',
          children: [
            el({ tag: 'H1', children: [txt('深入理解 TypeScript 控制流分析')] }),
            el({
              tag: 'P',
              style: { display: 'none' },
              children: [txt('隐藏广告文本不应被提取')],
            }),
            el({ tag: 'P', children: [txt(longParagraph)] }),
          ],
        }),
        el({ tag: 'ASIDE', children: [txt('侧边栏热门八卦推荐')] }),
        el({
          tag: 'LOCK-IN-PLS-UI',
          children: [txt('专注中 查技术报错 25:00')],
        }),
      ],
    });

    const { doc } = createMockDocAndWin(body);
    const snippet = extractPageSnippet(
      doc,
      'https://blog.example.com/ts-control-flow',
      360,
    );

    expect(snippet).toContain('深入理解 TypeScript 控制流分析');
    expect(snippet).not.toContain('顶部全站导航菜单');
    expect(snippet).not.toContain('__SECRET__');
    expect(snippet).not.toContain('隐藏广告文本');
    expect(snippet).not.toContain('侧边栏热门八卦推荐');
    expect(snippet).not.toContain('25:00');
    expect(Array.from(snippet).length).toBeLessThanOrEqual(360);
  });

  it('samples only currently visible viewport blocks sorted top-to-bottom in extractViewportSnippet', () => {
    const body = el({
      tag: 'BODY',
      rect: { top: -2000, bottom: 4000 },
      children: [
        // Scrolled off-screen above viewport (bottom <= 0)
        el({
          tag: 'ARTICLE',
          rect: { top: -600, bottom: -50 },
          children: [txt('首屏已滚走的旧技术推文：Vite 8 发布公告')],
        }),
        // Out-of-order DOM node that visually sits lower in viewport (top: 320)
        el({
          tag: 'ARTICLE',
          rect: { top: 320, bottom: 520 },
          children: [txt('视口下半部分帖子：娱乐圈八卦吃瓜大盘点')],
        }),
        // Visually higher in viewport (top: 60)
        el({
          tag: 'ARTICLE',
          rect: { top: 60, bottom: 260 },
          children: [txt('视口上半部分帖子：某网红搞笑整活视频')],
        }),
        // Below the fold (top >= innerHeight 800)
        el({
          tag: 'ARTICLE',
          rect: { top: 850, bottom: 1150 },
          children: [txt('尚未滚到的底部内容：Rust 异步运行时对比')],
        }),
        // Extension own UI inside viewport must be excluded
        el({
          tag: 'LOCK-IN-PLS-UI',
          rect: { top: 740, bottom: 780 },
          children: [txt('lock-in-pls 状态条文本')],
        }),
      ],
    });

    const { doc, win } = createMockDocAndWin(body, 800);
    const viewportText = extractViewportSnippet(doc, win, 480);

    expect(viewportText).not.toContain('Vite 8 发布公告');
    expect(viewportText).not.toContain('Rust 异步运行时对比');
    expect(viewportText).not.toContain('lock-in-pls 状态条文本');

    // Ordered top-to-bottom (top: 60 before top: 320)
    const upperIdx = viewportText.indexOf('视口上半部分帖子');
    const lowerIdx = viewportText.indexOf('视口下半部分帖子');
    expect(upperIdx).toBeGreaterThanOrEqual(0);
    expect(lowerIdx).toBeGreaterThan(upperIdx);
  });

  it('extracts active YouTube Shorts title/author/desc while strictly excluding left-sidebar subscription channels (<ytd-guide-renderer>) and inactive reels', () => {
    const shortsBody = el({
      tag: 'BODY',
      children: [
        // Top masthead shell
        el({
          tag: 'YTD-MASTHEAD',
          id: 'masthead-container',
          children: [txt('YouTube 搜索 通知')],
        }),
        // Left navigation & subscriptions drawer with study-related channel names
        el({
          tag: 'TP-YT-APP-DRAWER',
          children: [
            el({
              tag: 'YTD-GUIDE-RENDERER',
              id: 'guide',
              children: [
                el({
                  tag: 'DIV',
                  id: 'guide-content',
                  children: [
                    txt('订阅内容 微机分 IELTS 极客湾 MIT OpenCourseWare'),
                  ],
                }),
              ],
            }),
          ],
        }),
        el({
          tag: 'YTD-MINI-GUIDE-RENDERER',
          children: [txt('首页 Shorts 订阅内容')],
        }),
        // Shorts vertical feed container with previous, active, and next reels
        el({
          tag: 'YTD-SHORTS',
          children: [
            el({
              tag: 'YTD-REEL-VIDEO-RENDERER',
              rect: { top: -820, bottom: -20 },
              children: [
                el({
                  tag: 'H2',
                  children: [txt('Previous Short: Linux Kernel Tips')],
                }),
              ],
            }),
            el({
              tag: 'YTD-REEL-VIDEO-RENDERER',
              attrs: { 'is-active': '' },
              rect: { top: 56, bottom: 780 },
              children: [
                el({
                  tag: 'DIV',
                  id: 'overlay',
                  children: [
                    el({
                      tag: 'YT-SHORTS-VIDEO-TITLE-VIEW-MODEL',
                      children: [
                        el({
                          tag: 'H2',
                          children: [txt('Ranking smoothest moments')],
                        }),
                      ],
                    }),
                    el({
                      tag: 'YTD-CHANNEL-NAME',
                      id: 'channel-name',
                      children: [txt('@DailyViralClips')],
                    }),
                  ],
                }),
                el({
                  tag: 'DIV',
                  id: 'description',
                  children: [txt('Wait for number 1! #shorts #viral #funny')],
                }),
              ],
            }),
            el({
              tag: 'YTD-REEL-VIDEO-RENDERER',
              rect: { top: 820, bottom: 1580 },
              children: [
                el({
                  tag: 'H2',
                  children: [txt('Next Short: Funny Golden Retriever')],
                }),
              ],
            }),
          ],
        }),
      ],
    });

    const { doc, win } = createMockDocAndWin(shortsBody, 800);
    const snippet = extractPageSnippet(
      doc,
      'https://www.youtube.com/shorts/abc123smooth',
    );
    const activeTitle = extractYoutubeShortsActiveTitle(doc, win);

    expect(activeTitle).toBe('Ranking smoothest moments');
    expect(snippet).toContain('Ranking smoothest moments');
    expect(snippet).toContain('@DailyViralClips');
    expect(snippet).toContain('Wait for number 1!');

    // Must NEVER include left-sidebar subscribed study channels or non-active adjacent Shorts
    expect(snippet).not.toContain('微机分');
    expect(snippet).not.toContain('IELTS');
    expect(snippet).not.toContain('极客湾');
    expect(snippet).not.toContain('MIT OpenCourseWare');
    expect(snippet).not.toContain('Previous Short');
    expect(snippet).not.toContain('Next Short');

    // Viewport extractor on YouTube homepage / general YouTube pages also excludes left guide subscriptions
    const viewportText = extractViewportSnippet(doc, win, 480);
    expect(viewportText).not.toContain('微机分');
    expect(viewportText).not.toContain('IELTS');
    expect(viewportText).not.toContain('极客湾');
  });
});
