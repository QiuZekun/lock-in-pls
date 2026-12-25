import './style.css';

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  cssInjectionMode: 'ui',
  main() {
    // Phase 0 scaffold: Shadow DOM UI will be mounted on demand via createShadowRootUi in Phase 1+.
    // Do not inject any UI into host pages by default.
  },
});
