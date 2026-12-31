/** The stop tests in groups. The suite runs each in a process of its own, because all of them together take minutes with the checked build. */
export const stopParts = ["turns", "buffers", "transfers", "copies", "reads"] as const
export type StopPart = (typeof stopParts)[number]
/** What the names of its cases begin with. */
export const caseStart = (part: StopPart): string => `${part}:`
