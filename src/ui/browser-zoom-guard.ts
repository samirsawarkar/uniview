/**
 * Chromium zooms the whole page on ctrl/meta+wheel. Viewers own zoom, and a ctrl+wheel over
 * the tab bar or toolbar would otherwise rescale the UI with no way back.
 */
export function blockBrowserZoom(): void {
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) e.preventDefault();
    },
    { passive: false },
  );
}
