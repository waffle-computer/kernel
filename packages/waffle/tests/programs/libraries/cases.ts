import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "a library writes to the same output",
    script: "names output | cat",
    out: lines("the program", "a library", "the program again"),
  },
  {
    name: "a library names the clocks",
    script: "names clocks",
    out: lines(
      "a library means the same two clocks: yes",
      "it reads both: 0",
      "its steady one is the program's: yes",
      "so is the other one: yes",
    ),
  },
  {
    name: "a program and its library have one errno",
    script: "names errno",
    out: lines(
      "a library sees the program's error: yes",
      "the program sees that of a library: yes",
      "also one that no call has set: yes",
    ),
  },
  {
    name: "a weak function that the program has",
    script: "names weak",
    out: "the program adds: 42\n",
  },
  {
    name: "a library's variables are between the ends of the stack",
    script: "names stack",
    out: "a library's variable is on it: yes\n",
  },
  {
    name: "a library that wants a whole mebibyte",
    script: "names aligned",
    out: lines(
      "at a whole mebibyte: yes",
      "everything in it is as it was written: yes",
      "the library after it: it has its own text",
    ),
  },
  {
    name: "two names of one function",
    script: "names functions",
    out: lines("two names of one function have one address: yes", "called through both: 21 21"),
  },
  {
    // `docs/linking.md`: a name that the program doesn't have is the library's own.
    name: "two libraries with a function of the same name",
    script: "names twins",
    out: "the first one's, the second one's\n",
    fails: { linux: "ld.so gives both of them the function of the library that comes first" },
  },
  {
    name: "a library hears of the program's end",
    script: "names end | cat",
    out: lines("the program ends", "a library hears of it"),
  },
]
export default cases
