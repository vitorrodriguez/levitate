// Loaded before the CSS so the panel does not open with the wrong theme. The CSP forbids inline scripts.
// localStorage only keeps the copy of the setting; the one that counts is in chrome.storage.local.
(() => {
  const KEY = 'levitate_theme';
  const prefersLight = matchMedia('(prefers-color-scheme: light)');
  let choice = null;

  const read = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  };
  const apply = () => {
    const theme = choice === 'light' || choice === 'dark' ? choice : prefersLight.matches ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
  };

  globalThis.levitateApplyTheme = (next) => {
    choice = next;
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Without the copy, only the next opening takes a moment to get the theme right.
    }
    apply();
  };

  choice = read();
  apply();
  prefersLight.addEventListener('change', apply);
  addEventListener('storage', () => {
    choice = read();
    apply();
  });
})();
