/** Keep browser chrome in sync with the offline palette, including installed web views. */
export function applyTheme(doc: Document = document): void {
  const theme = doc.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (theme) theme.content = getComputedStyle(doc.documentElement).getPropertyValue("--bg").trim() || "#0d141b";
}
