import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';
import pkg from './package.json';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: {
    name: 'lock-in-pls',
    version: pkg.version,
    description:
      '基于意图与页面语义的 AI 专注浏览器扩展，温和防跑偏，顺手沉淀结论',
    icons: {
      16: 'icon/16.png',
      32: 'icon/32.png',
      48: 'icon/48.png',
      128: 'icon/128.png',
    },
    action: {
      default_title: 'lock-in-pls',
      default_icon: {
        16: 'icon/16.png',
        32: 'icon/32.png',
        48: 'icon/48.png',
        128: 'icon/128.png',
      },
    },
    permissions: ['storage', 'tabs', 'webNavigation', 'alarms'],
    host_permissions: ['http://*/*', 'https://*/*'],
    commands: {
      'toggle-focus': {
        suggested_key: {
          default: 'Alt+Shift+L',
          mac: 'Alt+Shift+L',
        },
        description: '开启专注或切换当前专注意图',
      },
    },
  },
  vite: () => ({
    plugins: [tailwindcss()],
  }),
});
