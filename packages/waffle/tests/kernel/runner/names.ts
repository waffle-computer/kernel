/** The words that the command line and the parts of the runner share. */
export const Kernel = { Today: "today", New: "new" } as const
export type Kernel = (typeof Kernel)[keyof typeof Kernel]

export const Engine = {
  /** Real Linux, for checking what a case expects. */
  Linux: "linux",
  Bun: "bun",
  Chromium: "chromium",
  Firefox: "firefox",
  WebKit: "webkit",
  /** The Mac's own browser. */
  Safari: "safari",
} as const
export type Engine = (typeof Engine)[keyof typeof Engine]

export const PLAYWRIGHT_ENGINES = [Engine.Chromium, Engine.Firefox, Engine.WebKit] as const
export type PlaywrightEngine = (typeof PLAYWRIGHT_ENGINES)[number]
export const isPlaywright = (engine: Engine): engine is PlaywrightEngine =>
  (PLAYWRIGHT_ENGINES as readonly Engine[]).includes(engine)
export const isBrowser = (engine: Engine): boolean =>
  isPlaywright(engine) || engine === Engine.Safari

export const matchesCase = (name: string, wanted: readonly string[]): boolean =>
  wanted.length === 0 || wanted.some((word) => name.includes(word))

/** When CI should run a suite. */
export const When = { Change: "change", Night: "night" } as const
export type When = (typeof When)[keyof typeof When]
