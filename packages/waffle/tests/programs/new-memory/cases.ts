/**
 * A program writes behind its own end, where the memory of a larger one before it still is. Nobody after it finds that, and the
 * kernel takes no address there.
 */
import { type Case, lines } from "../case.ts"

const ZERO = "0 bytes are not zero"
const SUM = (32 * 33) / 2 + 7
const after = (next: string): string =>
  `behind-threads leave; behind-threads write 2>/dev/null; ${next}`

const REFUSED = lines("read: EFAULT", "write: EFAULT", "random: EFAULT")
const TAKEN = lines("read: ok", "write: ok", "random: ok")

const cases: readonly Case[] = [
  {
    name: "a program that was larger in an earlier run ends where it says",
    script: "behind ask; behind ask",
    out: (lines("begins") + REFUSED + lines(ZERO) + TAKEN).repeat(2),
  },
  {
    name: "a program with threads ends where it says, for each of them",
    script: "behind-threads leave; behind-threads ask",
    out: lines("begins") + REFUSED + REFUSED + lines(ZERO) + TAKEN + TAKEN,
    threads: true,
  },
  {
    name: "a program with threads grows after one that wrote behind its end",
    script: after("behind-threads look"),
    out: lines(ZERO),
    threads: true,
  },
  {
    name: "a program with threads begins with its data in a large memory after one that wrote behind its end",
    // Two at the same time, because the first one may get a memory that nobody has used.
    script: after("begins-large begins-large"),
    out: lines(`its data: ${SUM}`, ZERO).repeat(2),
    threads: true,
  },
  {
    name: "a program grows after one that wrote behind its end",
    script: "behind leave; behind write 2>/dev/null; behind look",
    out: lines(ZERO),
  },
  {
    name: "a program and its child grow after two that wrote behind their end",
    // A memory is kept only when it is not much larger than a new one.
    script:
      "for how in leave write; do behind $how 1 & behind $how 1; wait; done 2>/dev/null; behind apart 1",
    out: lines(ZERO, ZERO),
  },
  {
    name: "a program grows after its child wrote behind its end",
    script: "behind children 2>/dev/null",
    out: lines(ZERO),
  },
  {
    name: "a program with threads grows after its child wrote behind its end",
    script: "behind-threads children 2>/dev/null",
    out: lines(ZERO),
    threads: true,
  },
]
export default cases
