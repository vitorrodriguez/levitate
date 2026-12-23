// Loaded before the CSS so the panel does not open with the wrong colors or text size. The CSP forbids inline scripts.
// localStorage only keeps the copy of the setting; the one that counts is in chrome.storage.local.
(() => {
  const KEYS = { theme: 'levitate_theme', hue: 'levitate_hue', text: 'levitate_text' };
  const HUES = ['signal', 'bottle', 'plum'];
  const SIZES = ['compact', 'normal', 'large'];
  const prefersLight = matchMedia('(prefers-color-scheme: light)');
  let choice = {};

  const read = () => {
    try {
      choice = Object.fromEntries(Object.entries(KEYS).map(([name, key]) => [name, localStorage.getItem(key)]));
    } catch {
      choice = {};
    }
  };
  const apply = () => {
    const { theme, hue, text } = choice;
    const { dataset } = document.documentElement;
    dataset.theme = theme === 'light' || theme === 'dark' ? theme : prefersLight.matches ? 'light' : 'dark';
    dataset.hue = HUES.includes(hue) ? hue : HUES[0];
    dataset.text = SIZES.includes(text) ? text : 'normal';
  };

  globalThis.levitateApplyTheme = (theme, hue = choice.hue, text = choice.text) => {
    choice = { theme, hue, text };
    try {
      for (const [name, key] of Object.entries(KEYS)) if (choice[name]) localStorage.setItem(key, choice[name]);
    } catch {
      // Without the copy, only the next opening takes a moment to get the look right.
    }
    apply();
  };

  read();
  apply();
  prefersLight.addEventListener('change', apply);
  addEventListener('storage', () => {
    read();
    apply();
  });
})();
