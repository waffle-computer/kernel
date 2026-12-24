/** A handler that doesn't come back, because it traps, runs out of stack or ends the program, while a call waits. */
import { type Case, lines } from "../case.ts"

const ENDINGS = ["trap", "overflow", "exit"]
const WAITS = {
  ppoll: "a `ppoll` that lets its signal in",
  read: "a read of an empty pipe",
} as const

export default Object.entries(WAITS).flatMap(([call, wait]) =>
  ENDINGS.map((ending): Case => ({
    name: `a handler's ${ending} ends the program in ${wait}`,
    script: `ends ${call} ${ending}`,
    out: lines(`${ending}: it ends so: 1, and as without a wait: 1`),
  })),
)
