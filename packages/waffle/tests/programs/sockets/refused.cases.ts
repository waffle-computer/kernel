/** What a program hears when the other side answers, and takes nothing more of what it sends. */
import { type Case, lines } from "../case.ts"

const NO_MORE = "write EPIPE and SIGPIPE, write EPIPE and SIGPIPE"
const NO_ERROR = "poll IN OUT HUP, SO_ERROR none, poll IN OUT HUP, SO_ERROR none"
/** The first call that could go wrong hears of the reset, and no other one. But whoever reads gets what has come before that. */
const ON_READING = "read 20000, then ECONNRESET, then the end"
const HEARD_ALREADY = "read 20000, then the end, then the end"

/** What `refused.c` prints for each scene on Linux. It is the same when the other side is another computer. */
export const REFUSED = {
  reads: lines(ON_READING, NO_MORE, NO_ERROR),
  writes: lines("write ECONNRESET, write EPIPE and SIGPIPE", NO_ERROR, HEARD_ALREADY),
  looks: lines(
    "poll IN OUT ERR HUP, SO_ERROR ECONNRESET, poll IN OUT HUP, SO_ERROR none",
    HEARD_ALREADY,
    NO_MORE,
  ),
  ends: lines(ON_READING, NO_MORE),
  sends: lines("no more goes: ECONNRESET", NO_MORE, HEARD_ALREADY),
  waits: lines("poll wakes: 1", ON_READING, NO_ERROR, NO_MORE),
  "after-its-end": lines(HEARD_ALREADY, NO_MORE, NO_ERROR),
} as const

const cases: readonly Case[] = Object.entries(REFUSED).map(([scene, out]) => ({
  name: `a program whose request is refused gets the answer and then the reset: ${scene}`,
  script: `refused ${scene}`,
  out,
}))
export default cases
