/** A program writes behind its own end, where the memory of a larger one before it still is. Nobody after it finds that. */
import { type Case, lines } from "../case.ts"

const ZERO = "0 bytes are not zero"
const SUM = (32 * 33) / 2 + 7
const after = (next: string): string =>
  `behind-threads leave; behind-threads write 2>/dev/null; ${next}`

const cases: readonly Case[] = [
  {
    name: "a program with threads grows after one that wrote behind its end",
    script: after("behind-threads look"),
    out: lines(ZERO),
    threads: true,
  },
  {
    name: "a program with threads begins with a large memory after one that wrote behind its end",
    // Three at the same time, because the first ones may get memories that nobody has used.
    script: after("begins-large begins-large begins-large"),
    out: lines(`its data: ${SUM}`, ZERO).repeat(3),
    threads: true,
  },
  {
    name: "a program grows after one that wrote behind its end",
    script: "behind leave; behind write 2>/dev/null; behind look",
    out: lines(ZERO),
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
