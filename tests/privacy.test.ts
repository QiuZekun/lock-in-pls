import { describe, expect, it } from 'vitest';
import { isPrivacyUrl } from '../src/core/privacy';

describe('Layer 1 privacy pass-through engine (isPrivacyUrl)', () => {
  describe('browser internal protocols, special schemes, and invalid URLs', () => {
    it('intercepts internal browser protocols, local files, and non-http(s) schemes', () => {
      expect(isPrivacyUrl('chrome://extensions/')).toBe(true);
      expect(isPrivacyUrl('chrome://newtab')).toBe(true);
      expect(isPrivacyUrl('edge://settings/profiles')).toBe(true);
      expect(isPrivacyUrl('about:blank')).toBe(true);
      expect(isPrivacyUrl('chrome-extension://abcdefghijklmnop/options.html')).toBe(
        true,
      );
      expect(isPrivacyUrl('file:///Users/dev/Documents/secret.pdf')).toBe(true);
      expect(isPrivacyUrl('devtools://devtools/bundled/inspector.html')).toBe(true);
      expect(isPrivacyUrl('brave://wallet')).toBe(true);
      expect(isPrivacyUrl('arc://settings')).toBe(true);
      expect(isPrivacyUrl('vivaldi://bookmarks')).toBe(true);
      expect(isPrivacyUrl('view-source:https://example.com/')).toBe(true);
      expect(isPrivacyUrl('data:text/html,<h1>Hello</h1>')).toBe(true);
      expect(isPrivacyUrl('   ')).toBe(true);
      expect(isPrivacyUrl('not-a-valid-url')).toBe(true);
    });
  });

  describe('localhost, loopback, LAN suffixes, and RFC1918 private IP ranges', () => {
    it('intercepts localhost, loopback IPv4/IPv6, and local domain suffixes', () => {
      expect(isPrivacyUrl('http://localhost:3000/dashboard')).toBe(true);
      expect(isPrivacyUrl('http://127.0.0.1:5173/')).toBe(true);
      expect(isPrivacyUrl('http://127.0.0.42:8080/api')).toBe(true);
      expect(isPrivacyUrl('http://0.0.0.0:8000/')).toBe(true);
      expect(isPrivacyUrl('http://[::1]:3000/')).toBe(true);
      expect(isPrivacyUrl('http://[::ffff:127.0.0.1]:8080/')).toBe(true);
      expect(isPrivacyUrl('http://macbook.local:4000/')).toBe(true);
      expect(isPrivacyUrl('http://router.lan/')).toBe(true);
      expect(isPrivacyUrl('http://web.localhost:5173/')).toBe(true);
      expect(isPrivacyUrl('https://grafana.internal/d/cpu')).toBe(true);
    });

    it('intercepts 192.168.*, 10.*, and exact 172.16.0.0/12 private ranges without false positives', () => {
      expect(isPrivacyUrl('http://192.168.1.1/')).toBe(true);
      expect(isPrivacyUrl('http://192.168.31.254:8080/')).toBe(true);
      expect(isPrivacyUrl('http://10.0.0.1/')).toBe(true);
      expect(isPrivacyUrl('http://10.255.255.254:9000/')).toBe(true);

      // 172.16.0.0/12 -> 172.16.x.x through 172.31.x.x inclusive
      expect(isPrivacyUrl('http://172.16.0.1/')).toBe(true);
      expect(isPrivacyUrl('http://172.24.10.5:3000/')).toBe(true);
      expect(isPrivacyUrl('http://172.31.255.254/')).toBe(true);

      // Public IPs outside 172.16.0.0/12 MUST NOT be treated as private LAN
      expect(isPrivacyUrl('http://172.15.255.254/')).toBe(false);
      expect(isPrivacyUrl('http://172.32.0.1/')).toBe(false);
      expect(isPrivacyUrl('https://8.8.8.8/')).toBe(false);

      // Public domain starting with '10.' MUST NOT be misclassified as 10.0.0.0/8 IPv4
      expect(isPrivacyUrl('https://10.example.com/articles/1')).toBe(false);
    });
  });

  describe('builtin sensitive domains (email, banking, payments, SSO)', () => {
    it('matches exact sensitive domains and subdomains on strict dot boundaries', () => {
      // Email
      expect(isPrivacyUrl('https://mail.google.com/mail/u/0/#inbox')).toBe(true);
      expect(isPrivacyUrl('https://outlook.live.com/mail/0/')).toBe(true);
      expect(isPrivacyUrl('https://mail.qq.com/cgi-bin/frame_html')).toBe(true);
      expect(isPrivacyUrl('https://mail.163.com/')).toBe(true);
      expect(isPrivacyUrl('https://mail.proton.me/u/0/inbox')).toBe(true);

      // Payments & banking
      expect(isPrivacyUrl('https://www.alipay.com/')).toBe(true);
      expect(isPrivacyUrl('https://excashier.alipay.com/standard/auth.htm')).toBe(
        true,
      );
      expect(isPrivacyUrl('https://pay.weixin.qq.com/')).toBe(true);
      expect(isPrivacyUrl('https://dashboard.stripe.com/payments')).toBe(true);
      expect(isPrivacyUrl('https://www.paypal.com/myaccount/summary')).toBe(true);
      expect(isPrivacyUrl('https://mybank.icbc.com.cn/icbc/newperbank')).toBe(true);
      expect(isPrivacyUrl('https://pbsz.ebank.cmbchina.com/')).toBe(true);

      // Unified identity providers
      expect(isPrivacyUrl('https://accounts.google.com/ServiceLogin')).toBe(true);
      expect(isPrivacyUrl('https://login.microsoftonline.com/common/oauth2')).toBe(
        true,
      );
      expect(isPrivacyUrl('https://appleid.apple.com/sign-in')).toBe(true);

      // Boundary safety: lookalike domains and non-mail Google search remain eligible
      expect(isPrivacyUrl('https://notalipay.com/promo')).toBe(false);
      expect(isPrivacyUrl('https://fakestripe.com/blog')).toBe(false);
      expect(isPrivacyUrl('https://www.google.com/search?q=ltspice')).toBe(false);
    });
  });

  describe('auth subdomain prefixes and sensitive path keywords', () => {
    it('matches login.*, auth.*, sso.*, oauth* subdomains and login/payment paths', () => {
      expect(isPrivacyUrl('https://login.taobao.com/member/login.jhtml')).toBe(
        true,
      );
      expect(isPrivacyUrl('https://auth.openai.com/authorize')).toBe(true);
      expect(isPrivacyUrl('https://sso.company.com/portal')).toBe(true);
      expect(isPrivacyUrl('https://corp.sso.company.com/portal')).toBe(true);
      expect(isPrivacyUrl('https://oauth.bilibili.com/callback')).toBe(true);
      expect(isPrivacyUrl('https://oauth2.googleapis.com/token')).toBe(true);

      // Sensitive path keywords
      expect(isPrivacyUrl('https://github.com/login')).toBe(true);
      expect(isPrivacyUrl('https://example.com/account/signin')).toBe(true);
      expect(isPrivacyUrl('https://example.com/user/sign-in')).toBe(true);
      expect(isPrivacyUrl('https://api.example.com/oauth/callback')).toBe(true);
      expect(isPrivacyUrl('https://shop.example.com/cart/checkout')).toBe(true);
      expect(isPrivacyUrl('https://shop.example.com/order/payment/confirm')).toBe(
        true,
      );
      expect(isPrivacyUrl('https://spa.example.com/#/login')).toBe(true);

      // Non-auth lookalike words must NOT false-trigger
      expect(isPrivacyUrl('https://author.example.com/posts/42')).toBe(false);
      expect(isPrivacyUrl('https://lesson.example.com/course/1')).toBe(false);
      expect(
        isPrivacyUrl('https://www.bilibili.com/video/BV1xx411c7mD'),
      ).toBe(false);
    });
  });

  describe('customPrivacyRules user-defined matching', () => {
    it('supports path rules (/...), domain boundary rules, and safe bare keyword tokens', () => {
      const customRules = ['/admin', 'corp.example.com', '*.secret.io', 'oa'];

      // Path prefix/contains rule
      expect(
        isPrivacyUrl('https://cms.public-site.com/admin/settings', customRules),
      ).toBe(true);
      expect(
        isPrivacyUrl('https://cms.public-site.com/blog/hello', customRules),
      ).toBe(false);

      // Domain boundary rule
      expect(isPrivacyUrl('https://corp.example.com/wiki', customRules)).toBe(
        true,
      );
      expect(
        isPrivacyUrl('https://git.corp.example.com/team/repo', customRules),
      ).toBe(true);
      expect(
        isPrivacyUrl('https://evilcorp.example.com/wiki', customRules),
      ).toBe(false);

      // Wildcard domain rule
      expect(isPrivacyUrl('https://hr.secret.io/payroll', customRules)).toBe(
        true,
      );

      // Safe bare keyword token ('oa' matches host label or path segment, NOT substring 'toast'/'road')
      expect(isPrivacyUrl('https://oa.company.cn/home', customRules)).toBe(true);
      expect(isPrivacyUrl('https://company.cn/oa/approvals', customRules)).toBe(
        true,
      );
      expect(
        isPrivacyUrl('https://toast.com/road-to-react', customRules),
      ).toBe(false);
    });
  });
});
