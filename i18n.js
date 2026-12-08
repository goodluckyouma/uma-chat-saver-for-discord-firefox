(() => {
  let ru = false;
  try {
    const ui = (browser.i18n && browser.i18n.getUILanguage && browser.i18n.getUILanguage()) || "";
    const first = (navigator.languages && navigator.languages[0]) || navigator.language || "";
    ru = /^ru\b/i.test(ui) || /^ru\b/i.test(first);
  } catch {}
  globalThis.DCE_LANG = ru ? "ru" : "en";
  globalThis.tr = (ruText, enText) => (ru ? ruText : enText);
  globalThis.localDate = (iso) => (iso ? (ru ? iso.split("-").reverse().join(".") : iso) : "");
})();
