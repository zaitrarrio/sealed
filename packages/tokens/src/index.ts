/** Sealed Signal tokens shared by web and mobile. Mint and slate workspace surfaces. */
export const color = {
  bg: "#0b1118",
  bgRaised: "#111b25",
  bgSunken: "#0d171f",
  line: "#2d3c48",
  lineStrong: "#375160",
  text: "#f2f6f9",
  textMuted: "#afc0cd",
  textSubtle: "#a2b7c5",
  amber: "#96f0ce",
  amberSoft: "#1a3636",
  crimson: "#dc827c",
  crimsonDeep: "#703338",
  crimsonText: "#ffc6aa",
  success: "#96f0ce",
  warning: "#96f0ce",
  danger: "#ffc6aa",
  paper: "#f4ede4",
  ink: "#102620",
} as const;

export const font = {
  display: "Fraunces",
  body: "DM Sans",
  mono: "JetBrains Mono",
} as const;

export const fontStack = {
  display: "'Fraunces', Georgia, serif",
  body: "'DM Sans', system-ui, -apple-system, Segoe UI, sans-serif",
  mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
} as const;

/** Type scale in px. */
export const size = { xs: 12, sm: 14, md: 16, lg: 20, xl: 28, xxl: 40, hero: 56 } as const;
export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 48 } as const;
export const radius = { sm: 6, md: 12, lg: 20, pill: 999 } as const;

export const googleFontsHref =
  "https://fonts.googleapis.com/css2?family=DM+Sans:wght@400..700&family=Fraunces:wght@300..700&family=JetBrains+Mono:wght@400;600&display=swap";

/** Standard Signal workspace. Managed builds keep their separate typography. */
export const signal = {
  background: color.bg, panel: color.bgRaised, text: "#f4f8fb", accent: color.amber,
  radius: 20, font: "Manrope",
} as const;
