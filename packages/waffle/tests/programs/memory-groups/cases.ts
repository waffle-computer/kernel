/** Several processes in one memory. Each member has its own globals, functions and stack there. */
import { type Case, lines, type ScriptCase } from "../case.ts"

const NOT_YET = "the kernel has no memory groups yet"
const NOT_ON_LINUX = "Linux has no such call"

/** What the kernel for Waffle does as Linux does. They need shared memory, which the kernel has only in a page. */
const both = (each: ScriptCase): Case => ({ ...each, threads: true, fails: { new: NOT_YET } })
/** What Linux has no call for. */
const here = (each: ScriptCase): Case => ({
  ...each,
  threads: true,
  fails: { new: NOT_YET, linux: NOT_ON_LINUX },
})
const LONG_MS = 60_000

const cases: readonly Case[] = [
  both({
    name: "a member reads and changes what the first one has in its memory",
    script: "shares together",
    out: lines("the member reads: 42", "it ended with: 7", "the first one reads: 43"),
  }),
  both({
    name: "a member of a member is in the same group",
    script: "shares grandchild",
    out: lines(
      "the member reads: 42",
      "the member of the member ended with: 7",
      "the first one reads: 43",
    ),
  }),
  both({
    name: "without the flag a program gets a memory of its own",
    script: "shares apart",
    out: lines("the stranger ended with: 0", "the first one still reads: 42"),
  }),
  {
    name: "each member has globals, functions and a stack of its own",
    script: "shares own",
    out: lines(
      "the member's counter begins with: 7",
      "its stack stays as it is: yes",
      "hello",
      "it called its own function, which answered: 15",
      "the first one's stack stays as it is: yes",
      "its counter: 8",
      "its function answers: 10",
      "both have places of their own: yes",
    ),
    threads: true,
    fails: { new: NOT_YET, linux: "processes with one memory have the same globals there" },
  },
  both({
    name: "the first one goes on, however a member ends",
    script: "shares ends",
    out: lines(
      "a trap ends only the member: yes",
      "killed while it computes: 137",
      "terminated while it computes: 143",
      "killed while it sleeps: 137",
      "the member reads: 42",
      "a new one ended with: 7",
      "the first one reads: 43",
    ),
  }),
  both({
    name: "a member becomes another program and leaves the group",
    script: "execs execs",
    out: lines(
      "another program",
      "it ended with: 0",
      "the member goes on when there is no such program",
      "the other ended with: 9",
      "the first one reads: 42",
    ),
  }),
  both({
    name: "a member goes on when the first one has ended",
    script: "execs leaves | cat",
    out: lines("the first one ends", "the member is still at work"),
  }),
  {
    name: "a program that is in no group can't begin a member",
    script: "outside",
    out: "a child in the memory of a program that is in no group: Invalid argument\n",
    fails: { linux: NOT_ON_LINUX },
  },

  both({
    name: "one process waits for a word, and another wakes it",
    script: "waits both",
    out: lines(
      "woken by the first one: 1",
      "the member: woken",
      "a word with another value: another value",
      "nobody calls: time is over",
      "the first one goes on when a member calls: yes",
      "the member ended with: 0",
    ),
  }),
  both({
    name: "as many processes are woken as were asked for",
    script: "waits several",
    out: lines(
      "asked for two, over: 2",
      "asked for all, woken: 2",
      "wrong answers: 0",
      "nobody is left to wake: 0",
    ),
  }),
  both({
    name: "the same address in another group is another word",
    script: "waits elsewhere",
    out: lines("woken in another group: 0", "the one in the other group: time is over"),
  }),
  both({
    name: "a process that is ended while it waits can no longer be woken",
    script: "waits ends",
    out: lines(
      "ended while it waited: 137",
      "left to wake: 0",
      "ended while it waited: 143",
      "left to wake: 0",
      "another one is woken: 1",
      "it: woken",
    ),
  }),
  here({
    name: "a process waits for 64 bits",
    script: "waits wides",
    out: lines(
      "only the upper half is another: another value",
      "nobody calls: time is over",
      "the member: woken",
      "an address that is not a multiple of 4: -28",
    ),
  }),

  here({
    name: "a member gets exactly the pages that it asks for, and they are empty",
    script: "pages grow",
    out: lines(
      "there are pages: yes",
      "pages that are not zero: 0",
      "the member's pages that are not zero: 0",
      "the next page is not zero: 0",
      "the member's pages that have changed: 0",
      "the first one's pages that have changed: 0",
      "more than there can be: -48",
      "and then a few: yes",
    ),
  }),
  here({
    name: "the pages of a member that has ended are used again",
    script: "pages again",
    out: "members of 100 without 1,000 empty pages: 0\n",
    limitMs: LONG_MS,
  }),
  here({
    name: "the pages of a member that was ended are used again",
    script: "pages after-ends",
    out: lines("members of 100 without pages: 0", "the first one gets as many, not zero: 0"),
    limitMs: LONG_MS,
  }),
  here({
    name: "a hundred groups, one after the other",
    script: "pages groups",
    out: "groups of 100 without empty pages: 0\n",
    limitMs: LONG_MS,
  }),

  here({
    name: "an area is there as long as somebody holds it",
    script: "areas hold",
    out: lines(
      "create: 0",
      "aligned: yes",
      "empty: yes",
      "the member attaches: 0",
      "it sees what the first one has written: yes",
      "the first one sees what the member has written: yes",
      "detach: 0",
      "a second detach: -8",
      "it is still there without the first one: yes",
      "attach when nobody has it: -8",
      "an area that never was: -8",
      "no length: -28",
      "an odd alignment: -28",
    ),
  }),
  here({
    name: "a pin of the group outlives the member that made it, and a member's own doesn't",
    script: "areas pins",
    out: lines(
      "held by one that has ended: -8",
      "pinned by one that has ended: -8",
      "its pin: -8",
      "the member's pin becomes the group's: 0",
      "pinned by the group: 0",
      "with what was in it: yes",
      "another member unpins it: 0",
      "a second time: -8",
      "the area: -8",
    ),
  }),
  here({
    name: "a publication outlives the member that made it, and only that one can withdraw it",
    script: "areas publications",
    out: lines(
      "the member publishes: 0",
      "another kind: -8",
      "open what an ended one has published: 0",
      "its area, length and number: yes",
      "with what was in it: yes",
      "nothing for a second area: 0",
      "detach: 0",
      "withdraw what somebody else has published: -8",
      "two areas: 0",
      "they stay: 0",
      "a member withdraws it: 8",
      "the first one withdraws it: 0",
      "a second time: -8",
      "the first area: -8",
      "the second: -8",
      "publish what nobody has: -8",
    ),
  }),
  here({
    name: "areas that were given back are used again, and are empty",
    script: "areas many",
    out: "areas of 1,000 that were not empty: 0\n",
    limitMs: LONG_MS,
  }),
]
export default cases
