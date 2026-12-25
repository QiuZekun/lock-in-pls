import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: {
    name: 'lock-in-pls',
    version: '0.1.0',
    description:
      '基于意图与页面语义的 AI 专注浏览器扩展 / AI intent-based focus browser extension',
    permissions: ['storage', 'tabs', 'webNavigation', 'alarms'],
    host_permissions: ['http://*/*', 'https://*/*'],
    commands: {
      'toggle-focus': {
        suggested_key: {
          default: 'Alt+Shift+L',
          mac: 'Alt+Shift+L',
        },
        description: '开启或切换专注模式 (Toggle focus mode)',
      },
    },
  },
  vite: () => ({
    plugins: [tailwindcss()],
  }),
});
