import { fault } from "../../lock/changes.ts"
import { Source } from "../changes.ts"
import { TerminalProperty } from "./properties.ts"

const SLEEPS = "  sleep(kernel.words, wakeWordOf(kernel), seen, limitMs)\n"
const sleepsElsewhere = (when: string): string => `  const isWrong = ${when}
  const word = wakeWordOf(kernel) + (isWrong ? KernelRows.W.Used - KernelRows.W.Wake : 0)
  sleep(kernel.words, word, isWrong ? Atomics.load(kernel.words, word) : seen, limitMs)
`
/** Beside the core. The page draws what the terminal prints, and the host puts its programs to sleep. */
export const terminalHostFaults = [
  fault(
    "page-asks-who-is-left-after-its-last-look",
    TerminalProperty.SCREEN,
    Source.PAGE_SCREEN,
    "      if (isLast) return undefined\n",
    "      if (this.isLast || this.screens.terminals.isLeft(this.terminal)) return undefined\n",
  ),
  fault(
    "sleeps-for-another-word-until-its-time-is-over",
    TerminalProperty.OWN_WORD,
    Source.TABLES,
    SLEEPS,
    sleepsElsewhere("limitMs < Infinity"),
  ),
  fault(
    "sleeps-for-another-word-without-an-end",
    TerminalProperty.OWN_WORD,
    Source.TABLES,
    SLEEPS,
    sleepsElsewhere("limitMs === Infinity"),
  ),
]
