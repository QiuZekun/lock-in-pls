export default defineBackground(() => {
  console.info('[lock-in-pls] Background service worker initialized', {
    id: browser.runtime.id,
  });
});
