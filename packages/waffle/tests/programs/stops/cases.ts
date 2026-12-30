/** Whatever a program computes, a signal ends it at once. */
import { type Case, lines, PROMPT } from "../case.ts"

enum What {
  Loop = "loop",
  Calls = "calls",
  Fill = "fill",
  Copy = "copy",
}
const NAMES = {
  [What.Loop]: "a loop",
  [What.Calls]: "calls without a loop",
  [What.Fill]: "a fill of 1 GiB",
  [What.Copy]: "a copy of 1 GiB",
} as const
const WHERE = {
  main: { of: "", threads: false },
  child: { of: " in a forked child", threads: false },
  thread: { of: " in a thread", threads: true },
} as const
const SIGNALS = { 9: "kill -9", 2: "an interrupt" } as const
/** It ends programs eight times, each after it has moved a GiB. */
const LIMIT_MS = 120_000

const isLarge = (what: What): boolean => what === What.Fill || what === What.Copy
const whats = Object.values(What)
const stopped = Object.entries(WHERE).flatMap(([where, { of, threads }]) =>
  whats.flatMap((what) =>
    Object.entries(SIGNALS).map(([signal, name]): Case => {
      // For threads `interrupt-bulk.test.ts` counts the pieces, and `interrupt_differential.rs` holds the tool to the same.
      const isAsked = !threads && isLarge(what)
      return {
        name: `${name} ends ${NAMES[what]}${of}`,
        script: `stop ${where} ${what} ${signal}`,
        out: lines(`ended by ${signal}`, ...(isAsked ? ["in the middle"] : [])),
        limitMs: LIMIT_MS,
        threads,
        isLarge: isLarge(what),
      }
    }),
  ),
)
const interrupted = whats.map((what): Case => ({
  name: `Ctrl-C ends ${NAMES[what]}`,
  isLarge: isLarge(what),
  async talk(terminal) {
    await terminal.see(PROMPT)
    await terminal.type(`busy ${what}\n`)
    await terminal.see("busy\r\n")
    await terminal.type("\x03")
    await terminal.see(PROMPT)
  },
}))
export default stopped.concat(interrupted)
