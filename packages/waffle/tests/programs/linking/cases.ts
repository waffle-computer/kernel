import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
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
    script: "echo now | waits compute & sleep 0.3; kill $!; wait $!; echo $?",
    out: lines("the constructor read: now", 143),
  },
  {
    name: "a signal ends a program while a constructor of a library waits",
    script: "sleep 2 | waits & sleep 0.3; kill $!; wait $!; echo $?",
    out: "143\n",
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
