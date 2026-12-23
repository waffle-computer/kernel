/** What a page and a Worker that it can silence tell each other. Each is 0 or 1. */
export const Word = {
  /** The Worker is to be silent. */
  SILENT: 0,
  /** It sleeps, and looks at the other word when it wakes. */
  ASLEEP: 1,
  COUNT: 2,
} as const
