import { describe, expect, it } from 'vitest';
import { DEFAULT_HIGH_RISK_DOMAINS } from '../src/constants/defaults';
import {
  classifyPage,
  normalizeUrlForCache,
  sanitizeUrlForLlm,
} from '../src/core/url';

describe('Layer 2 URL normalization, LLM sanitization & page classifier', () => {
  describe('normalizeUrlForCache', () => {
    it('strips tracking parameters and pure hashes while retaining & sorting content query params', () => {
      const biliUrl1 =
        'https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007.tianma.1-1-1.click&vd_source=abcdef123456&p=2#reply123';
      const biliUrl2 =
        'https://www.bilibili.com/video/BV1xx411c7mD?p=2&utm_source=copy_web&share_source=weixin&from=search';

      expect(normalizeUrlForCache(biliUrl1)).toBe(
        'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      );
      expect(normalizeUrlForCache(biliUrl2)).toBe(
        'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      );

      // YouTube video ID & playlist/query ordering stability
      const ytA =
        'https://www.youtube.com/watch?feature=shared&v=dQw4w9WgXcQ&fbclid=IwAR123&gclid=EAIa456';
      const ytB =
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&feature=shared#t=30';
      expect(normalizeUrlForCache(ytA)).toBe(
        'https://www.youtube.com/watch?feature=shared&v=dQw4w9WgXcQ',
      );
      expect(normalizeUrlForCache(ytB)).toBe(normalizeUrlForCache(ytA));

      // Xiaohongshu xsec_token / xsec_source stripping
      const xhs =
        'https://www.xiaohongshu.com/explore/6642a1c0000000001e034abc?xsec_token=ABcDefG&xsec_source=pc_feed&ref=home';
      expect(normalizeUrlForCache(xhs)).toBe(
        'https://www.xiaohongshu.com/explore/6642a1c0000000001e034abc',
      );

      // Search query retention (?q=, ?keyword=, ?search_query=, ?wd=, ?id=)
      expect(
        normalizeUrlForCache(
          'https://search.bilibili.com/all?vt=123&keyword=ltspice&from_source=webtop_search',
        ),
      ).toBe('https://search.bilibili.com/all?keyword=ltspice&vt=123');
    });

    it('preserves meaningful SPA hash routes while stripping anchor hashes', () => {
      expect(
        normalizeUrlForCache('https://docs.example.com/guide#installation'),
      ).toBe('https://docs.example.com/guide');

      expect(
        normalizeUrlForCache('https://internal-app.example.com/#/course/101/'),
      ).toBe('https://internal-app.example.com/#/course/101');
    });
  });

  describe('sanitizeUrlForLlm', () => {
    it('removes sensitive credential query params and basic-auth credentials without stripping keyword/author', () => {
      const raw =
        'https://user:supersecret@search.bilibili.com/all?keyword=oauth2&token=eyJhbGci&api_key=sk-12345&clientSecret=sec_99&password=123&auth=xyz&session_id=sid_1&code=9876&ticket=ST-1&author=alice&utm_medium=social';

      const sanitized = sanitizeUrlForLlm(raw);

      expect(sanitized).toBe(
        'https://search.bilibili.com/all?author=alice&keyword=oauth2',
      );
      expect(sanitized).not.toContain('eyJhbGci');
      expect(sanitized).not.toContain('sk-12345');
      expect(sanitized).not.toContain('supersecret');
    });
  });

  describe('classifyPage across all 10 high-risk domains & regular sites', () => {
    it('classifies search pages on high-risk domains as grace-eligible and NOT feed', () => {
      const highRiskSearchUrls = [
        'https://search.bilibili.com/all?keyword=ltspice',
        'https://search.bilibili.com/',
        'https://www.youtube.com/results?search_query=circuit+simulation',
        'https://x.com/search?q=wxt+extension&src=typed_query',
        'https://twitter.com/search?q=react',
        'https://www.xiaohongshu.com/search_result?keyword=obsidian',
        'https://s.taobao.com/search?q=%E7%A4%BA%E6%B3%A2%E5%99%A8',
        'https://search.jd.com/Search?keyword=stm32',
        'https://www.zhihu.com/search?type=content&q=typescript',
        'https://s.weibo.com/weibo?q=deepseek',
        'https://www.douyin.com/search/fpga%E6%95%99%E7%A8%8B',
      ];

      for (const url of highRiskSearchUrls) {
        const res = classifyPage(url, DEFAULT_HIGH_RISK_DOMAINS);
        expect(res.isHighRisk, url).toBe(true);
        expect(res.pageType, url).toBe('search');
        expect(res.isGraceEligible, url).toBe(true);
        expect(res.isFeed, url).toBe(false);
        expect(res.isPortalHome, url).toBe(false);
      }
    });

    it('distinguishes searchable_portal homepages (grace-eligible + isPortalHome) from secondary portal feeds', () => {
      const biliRoot = classifyPage(
        'https://www.bilibili.com/',
        DEFAULT_HIGH_RISK_DOMAINS,
      );
      expect(biliRoot).toEqual({
        pageType: 'homepage',
        isHighRisk: true,
        matchedDomain: 'bilibili.com',
        isFeed: true,
        isGraceEligible: true,
        homePolicy: 'searchable_portal',
        isPortalHome: true,
      });

      const biliOverseas = classifyPage(
        'https://www.bilibili.com/zh-Hans/',
        DEFAULT_HIGH_RISK_DOMAINS,
      );
      expect(biliOverseas).toEqual({
        pageType: 'homepage',
        isHighRisk: true,
        matchedDomain: 'bilibili.com',
        isFeed: true,
        isGraceEligible: true,
        homePolicy: 'searchable_portal',
        isPortalHome: true,
      });

      const portalHomeUrls = [
        'https://www.youtube.com/',
        'https://x.com/',
        'https://x.com/home',
        'https://twitter.com/home',
        'https://www.xiaohongshu.com/',
        'https://www.xiaohongshu.com/explore',
        'https://www.taobao.com/',
        'https://www.jd.com/',
        'https://www.zhihu.com/',
        'https://weibo.com/',
      ];

      for (const url of portalHomeUrls) {
        const res = classifyPage(url, DEFAULT_HIGH_RISK_DOMAINS);
        expect(res.isHighRisk, url).toBe(true);
        expect(res.isFeed, url).toBe(true);
        expect(res.homePolicy, url).toBe('searchable_portal');
        expect(res.isGraceEligible, url).toBe(true);
        expect(res.isPortalHome, url).toBe(true);
      }

      const secondaryPortalFeedUrls = [
        'https://www.youtube.com/feed/trending',
        'https://www.youtube.com/feed/subscriptions',
        'https://x.com/explore',
        'https://www.zhihu.com/hot',
        'https://www.zhihu.com/follow',
        'https://weibo.com/hot',
      ];

      for (const url of secondaryPortalFeedUrls) {
        const res = classifyPage(url, DEFAULT_HIGH_RISK_DOMAINS);
        expect(res.isHighRisk, url).toBe(true);
        expect(res.pageType, url).toBe('feed');
        expect(res.isFeed, url).toBe(true);
        expect(res.homePolicy, url).toBe('searchable_portal');
        expect(res.isGraceEligible, url).toBe(true);
        expect(res.isPortalHome, url).toBe(false);
      }
    });

    it('classifies douyin.com and explicit immersive feed paths (youtube.com/shorts, tiktok.com, bilibili.com/v/popular) with isGraceEligible: false and isPortalHome: false', () => {
      const douyinRoot = classifyPage(
        'https://www.douyin.com/',
        DEFAULT_HIGH_RISK_DOMAINS,
      );
      expect(douyinRoot).toEqual({
        pageType: 'homepage',
        isHighRisk: true,
        matchedDomain: 'douyin.com',
        isFeed: true,
        isGraceEligible: false,
        homePolicy: 'immersive_feed',
        isPortalHome: false,
      });

      const immersiveHighRiskFeedUrls = [
        'https://www.douyin.com/discover',
        'https://www.douyin.com/hot',
        'https://www.youtube.com/shorts',
        'https://www.youtube.com/shorts/dQw4w9WgXcQ',
        'https://www.bilibili.com/v/popular',
        'https://www.bilibili.com/v/popular/weekly',
      ];

      for (const url of immersiveHighRiskFeedUrls) {
        const res = classifyPage(url, DEFAULT_HIGH_RISK_DOMAINS);
        expect(res.isHighRisk, url).toBe(true);
        expect(res.pageType, url).toBe('feed');
        expect(res.isFeed, url).toBe(true);
        expect(res.homePolicy, url).toBe('immersive_feed');
        expect(res.isGraceEligible, url).toBe(false);
        expect(res.isPortalHome, url).toBe(false);
      }

      // tiktok.com is explicitly classified as immersive_feed even when not listed in highRiskDomains
      const tiktokRes = classifyPage(
        'https://www.tiktok.com/',
        DEFAULT_HIGH_RISK_DOMAINS,
      );
      expect(tiktokRes.homePolicy).toBe('immersive_feed');
      expect(tiktokRes.isFeed).toBe(true);
      expect(tiktokRes.isGraceEligible).toBe(false);
      expect(tiktokRes.isPortalHome).toBe(false);

      // User per-site homePolicy customization works bidirectionally
      const customRules = [
        {
          domain: 'bilibili.com',
          feedPaths: ['/'],
          homePolicy: 'immersive_feed' as const,
        },
        {
          domain: 'douyin.com',
          feedPaths: ['/'],
          homePolicy: 'searchable_portal' as const,
        },
      ];
      const strictBili = classifyPage('https://www.bilibili.com/', customRules);
      expect(strictBili.homePolicy).toBe('immersive_feed');
      expect(strictBili.isGraceEligible).toBe(false);
      expect(strictBili.isPortalHome).toBe(false);

      const portalDouyin = classifyPage('https://www.douyin.com/', customRules);
      expect(portalDouyin.homePolicy).toBe('searchable_portal');
      expect(portalDouyin.isGraceEligible).toBe(true);
      expect(portalDouyin.isPortalHome).toBe(true);
    });

    it('classifies specific detail/video/post/note pages as content (not feed, not grace-eligible)', () => {
      const contentUrls = [
        'https://www.bilibili.com/video/BV1xx411c7mD',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://x.com/karpathy/status/1800000000000',
        'https://www.xiaohongshu.com/explore/6642a1c0000000001e034abc',
        'https://item.taobao.com/item.htm?id=778899',
        'https://item.jd.com/1000123456.html',
        'https://www.zhihu.com/question/123456/answer/789012',
        'https://zhuanlan.zhihu.com/p/654321',
      ];

      for (const url of contentUrls) {
        const res = classifyPage(url, DEFAULT_HIGH_RISK_DOMAINS);
        expect(res.isHighRisk, url).toBe(true);
        expect(res.pageType, url).toBe('content');
        expect(res.isFeed, url).toBe(false);
        expect(res.isGraceEligible, url).toBe(false);
        expect(res.isPortalHome, url).toBe(false);
      }
    });

    it('handles non-high-risk websites without triggering grace or feed flags and respects domain dot boundaries', () => {
      expect(
        classifyPage(
          'https://www.netflix.com/browse',
          DEFAULT_HIGH_RISK_DOMAINS,
        ),
      ).toEqual({
        pageType: 'content',
        isHighRisk: false,
        isFeed: false,
        isGraceEligible: false,
        isPortalHome: false,
      });

      expect(
        classifyPage(
          'https://www.google.com/search?q=wxt+shadow+dom',
          DEFAULT_HIGH_RISK_DOMAINS,
        ),
      ).toEqual({
        pageType: 'search',
        isHighRisk: false,
        isFeed: false,
        isGraceEligible: false,
        isPortalHome: false,
      });
    });
  });
});
