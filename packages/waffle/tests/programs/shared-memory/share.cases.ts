/** Several processes with the same bytes. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "shared: memory without a file, after a fork",
    script: "share anonymous; echo status $?",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    name: "shared: a memory file, after a fork",
    script: "share inherited; echo status $?",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    name: "shared: two that know only the name",
    script: "share named; echo status $?",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    name: "shared: private memory is not",
    script: "share private; echo status $?",
    out: lines("the parent sees: parent", "child: status 0", "status 0"),
  },
  {
    name: "shared: a grandchild",
    script: "share generations; echo status $?",
    out: lines("child: status 0", "all of them: parent child grandchild", "status 0"),
  },
  {
    name: "shared: a counter that goes back and forth",
    script: "share turns; echo status $?",
    out: lines("2000 of 2000", "child: status 0", "status 0"),
  },
  {
    name: "shared: two store side by side",
    script: "share neighbours; echo status $?",
    out: lines("child: status 0", "wrong bytes: 0", "status 0"),
  },
  {
    name: "shared: mappings of different lengths",
    script: "share lengths; echo status $?",
    out: lines(
      "in the page of both: same page",
      "in the third page: third page",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "shared: one stores, and one only reads and writes",
    script: "share calls; echo status $?",
    out: lines("what the other one wrote: written", "child: status 0", "status 0"),
  },
  {
    name: "shared: a mapping for reading sees each change",
    script: "share reader; echo status $?",
    out: lines("child: status 0", "status 0"),
  },
  {
    name: "shared: the first one exits",
    script: "share exit; echo status $?",
    out: lines(
      "while it is there: left behind",
      "child: status 0",
      "in memory: Left behind, mine",
      "in the file: Left behind",
      "and it goes on: goes on",
      "status 0",
    ),
  },
  {
    name: "shared: the first one is killed",
    script: "share killed; echo status $?",
    out: lines(
      "while it is there: left behind",
      "child: signal 9",
      "in memory: Left behind, mine",
      "in the file: Left behind",
      "and it goes on: goes on",
      "status 0",
    ),
  },
  {
    name: "shared: the first one runs another program",
    script: "share exec; echo status $?",
    out: lines(
      "while it is there: left behind",
      "child: status 0",
      "in memory: Left behind, mine",
      "in the file: Left behind",
      "and it goes on: goes on",
      "status 0",
    ),
  },
  {
    name: "shared: the first one unmaps",
    script: "share unmap; echo status $?",
    out: lines(
      "while it is there: left behind",
      "child: status 0",
      "in memory: Left behind, mine",
      "in the file: Left behind",
      "and it goes on: goes on",
      "status 0",
    ),
  },
  {
    name: "shared: nobody has it any more, and its name is left",
    script: "share only-name; echo status $?",
    out: lines("child: status 0", "whoever opens it later: Left behind", "status 0"),
  },
  {
    name: "shared: the first of three is killed",
    script: "share first-leaves; echo status $?",
    out: lines("first: signal 9", "the second sees: from the third", "third: status 0", "status 0"),
  },
  {
    name: "shared: a child unmaps what its parent has",
    script: "share child-unmaps; echo status $?",
    out: lines(
      "child: status 0",
      "the parent sees: child",
      "and stores: child and parent",
      "status 0",
    ),
  },
  {
    name: "shared: the next program maps it anew",
    script: "share through-exec; echo status $?",
    out: lines("the next program sees: before exec", "status 0"),
  },
  {
    name: "shared: two that wait for each other without a call",
    script: "share without-calls; echo status $?",
    out: lines("both have waited, and the value is 42", "child: status 0", "status 0"),
  },
  {
    name: "shared: atomic sums of three processes",
    script: "share sums; echo status $?",
    out: lines("60000 of 60000", "status 0"),
  },
]
export default cases
