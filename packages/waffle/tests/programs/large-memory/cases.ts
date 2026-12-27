/**
 * Programs with threads that begin with 1 GiB and may have 3.75, and what they do above 2 GiB. None grows to more than 3: all shared
 * memories of a system may have 4 GiB together, they stay when their programs end, and two of these programs run at once.
 */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "threads wait for each other above 2 GiB",
    script: "high waits",
    out: lines("the same table: 1", "turns: 4000", "sum: 80000", "nobody comes: 1", "64 bits: ok"),
  },
  { name: "threads have their stacks above 2 GiB", script: "high stacks", out: lines("stacks: 4") },
  {
    name: "long reads and writes above 2 GiB",
    script: "high moves",
    out: lines("written: 1", "read: 1", "received: 1"),
  },
  {
    name: "a thread uses memory above 2.5 GiB that came while it slept",
    script: "high grows",
    out: lines("above 2.5 GiB: 1", "zeros: 1000", "the other wrote: 1"),
  },
  {
    name: "the next one finds nothing of the one before",
    script: "high leaves; high looks",
    out: lines("0 bytes are not zero"),
  },
  {
    name: "another large program and a small one start beside it",
    script: "high starts",
    out: lines("high is here", "high ended: 0", "small is here", "small ended: 0", "kept: 1"),
  },
  {
    name: "a small one goes on as a large one, and that as a small one",
    script: "small next; small next",
    out: lines("small goes on as high", "high goes on as small", "small is here").repeat(2),
  },
  {
    name: "a large program forks",
    script: "high-forks",
    out: lines("a child with 1 GiB: 1", "a child with more, or none: 1", "it goes on"),
  },
  {
    // Not a large one. It takes all shared memories of its system, so it has to have that alone too.
    name: "a program with threads forks until there is no memory for one more child that waits",
    script: "many-children",
    out: lines(
      "many have begun: 1",
      "all of them, or there was no memory: 1",
      "each has ended well: 1",
      "there is room for the next one: 1",
      "it goes on",
    ),
  },
]
export default cases.map((each) => ({ ...each, isLarge: true, limitMs: 120_000 }))
