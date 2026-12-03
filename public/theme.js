/*
 * Theme before the first paint (a classic, blocking script in <head>: modules run
 * too late and would flash the dark theme). The preference ("system", "light" or
 * "dark") is kept in this browser and, for signed-in users, on the server (the app
 * calls FinanceChatTheme.set() with the saved value after login). "system" follows
 * the operating system, live.
 */
(function () {
  var KEY = 'finance-chat-theme';
  var CHOICES = { system: true, light: true, dark: true };
  var BACKGROUND = { dark: '#060711', light: '#f3f1fa' };
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  var preference = 'system';
  try {
    var stored = window.localStorage.getItem(KEY);
    if (CHOICES[stored]) preference = stored;
  } catch (error) { /* storage blocked: follow the system */ }

  function resolved() {
    if (preference !== 'system') return preference;
    return media && media.matches ? 'light' : 'dark';
  }

  function apply() {
    var theme = resolved();
    var root = document.documentElement;
    root.setAttribute('data-theme', theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', BACKGROUND[theme]);
    var scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', theme);
  }

  function onSystemChange() {
    if (preference === 'system') apply();
  }
  if (media) {
    if (media.addEventListener) media.addEventListener('change', onSystemChange);
    else if (media.addListener) media.addListener(onSystemChange);
  }
  // Another tab (or the desktop quick window) changed the preference.
  window.addEventListener('storage', function (event) {
    if (event.key === KEY && CHOICES[event.newValue] && event.newValue !== preference) {
      preference = event.newValue;
      apply();
    }
  });

  window.FinanceChatTheme = {
    get preference() { return preference; },
    get theme() { return resolved(); },
    set: function (value) {
      if (!CHOICES[value]) return;
      preference = value;
      try { window.localStorage.setItem(KEY, value); } catch (error) { /* kept for this page only */ }
      apply();
    },
  };
  apply();
})();
