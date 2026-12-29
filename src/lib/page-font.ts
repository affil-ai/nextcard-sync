// Shadow roots inherit the page's font registry. Register a namespaced face
// when the extension shows a banner, without changing the page's own fonts.
let font: FontFace | undefined;

export function loadPageFont() {
  if (font || typeof FontFace === "undefined" || !document.fonts) return;
  const url = chrome.runtime.getURL("fonts/nunito-latin.woff2");
  font = new FontFace("nextcard Nunito", `url("${url}") format("woff2")`, {
    weight: "200 1000", display: "swap",
  });
  document.fonts.add(font);
  void font.load().catch(() => {
    // Keep the system fallback on pages that block extension fonts.
    if (font) document.fonts.delete(font);
    font = undefined;
  });
}
