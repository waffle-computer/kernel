import { type Case, lines } from "../case.ts"

/** The program says how far it is, and no length of time decides whether the signal comes too early or too late. */
const UNTIL_TOLD = "until [ -s told ]; do sleep 0.1; done"

const cases: readonly Case[] = [
  {
    name: "the program of the guide adds with its engine",
    script: "engines 1+2+39; engines; echo $?",
    out: lines(42, 2),
  },
  {
    name: "a library starts another program and waits for it",
    script: "spawns",
    out: lines("from a child", "it ended with 3"),
  },
  {
    name: "a constructor of a library waits",
    script: "(sleep 0.2; echo late) | waits",
    out: "the constructor read: late\n",
  },
  {
    name: "a signal is handled while a library computes",
    script: "echo now | waits signal",
    out: lines("the constructor read: now", "the alarm rang while the library was at work"),
  },
  {
    name: "a signal ends a program while a library computes",
    script: `echo now | waits compute >told & ${UNTIL_TOLD}; kill $!; wait $!; echo $?; cat told`,
    out: lines(143, "the constructor read: now"),
  },
  {
    name: "a signal ends a program while a constructor of a library waits",
    // The shell holds the other end, so there is never a line, nor an end of the input.
    script: `fifo in; waits <in 2>told & exec 3>in; ${UNTIL_TOLD}; kill $!; wait $!; echo $?; cat told`,
    out: lines(143, "the constructor reads"),
  },
  {
    name: "the same program many times, one after the other and side by side",
    script:
      "joined >once; for i in 1 2 3 4 5 6; do joined | cmp - once || echo differs; done; for i in 1 2 3 4 5 6; do joined >$i & done; wait; for i in 1 2 3 4 5 6; do cmp $i once || echo differs; done; wc -l <once",
    out: "17\n",
  },
  {
    name: "a copy of the program runs from its file",
    script: "cp $(command -v joined) mine; ./mine | head -n 2",
    out: lines("plugins: 2, there before the program's own constructor: 2", "first: 10"),
    fails: { linux: "the libraries are files of their own there, and stay in the other folder" },
  },
]
export default cases
