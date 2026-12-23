/** Several processes with the same bytes. */
import { type Case, lines } from "../case.ts"
import { notYet } from "./not-yet.ts"

/** The same scenes with threads and without. Only a program with threads has a memory that others can map. */
const PROGRAMS = ["share", "share-alone"] as const
/** Nothing is shared in this one. */
const PRIVATE = "private"
interface Scene {
  readonly scene: string
  readonly name: string
  readonly out: string
}
const scenes: readonly Scene[] = [
  {
    scene: "anonymous",
    name: "memory without a file, after a fork",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    scene: "inherited",
    name: "a memory file, after a fork",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    scene: "named",
    name: "two that know only the name",
    out: lines("the parent sees: from the child", "child: status 0", "status 0"),
  },
  {
    scene: PRIVATE,
    name: "private memory is not",
    out: lines("the parent sees: parent", "child: status 0", "status 0"),
  },
  {
    scene: "generations",
    name: "a grandchild",
    out: lines("child: status 0", "all of them: parent child grandchild", "status 0"),
  },
  {
    scene: "turns",
    name: "a counter that goes back and forth",
    out: lines("2000 of 2000", "child: status 0", "status 0"),
  },
  {
    scene: "neighbours",
    name: "two store side by side",
    out: lines("child: status 0", "wrong bytes: 0", "status 0"),
  },
  {
    scene: "lengths",
    name: "mappings of different lengths",
    out: lines(
      "in the page of both: same page",
      "in the third page: third page",
      "child: status 0",
      "status 0",
    ),
  },
  {
    scene: "calls",
    name: "one stores, and one only reads and writes",
    out: lines("what the other one wrote: written", "child: status 0", "status 0"),
  },
  {
    scene: "reader",
    name: "a mapping for reading sees each change",
    out: lines("child: status 0", "status 0"),
  },
  {
    scene: "exit",
    name: "the first one exits",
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
    scene: "killed",
    name: "the first one is killed",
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
    scene: "exec",
    name: "the first one runs another program",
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
    scene: "unmap",
    name: "the first one unmaps",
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
    scene: "only-name",
    name: "nobody has it any more, and its name is left",
    out: lines("child: status 0", "whoever opens it later: Left behind", "status 0"),
  },
  {
    scene: "first-leaves",
    name: "the first of three is killed",
    out: lines("first: signal 9", "the second sees: from the third", "third: status 0", "status 0"),
  },
  {
    scene: "child-unmaps",
    name: "a child unmaps what its parent has",
    out: lines(
      "child: status 0",
      "the parent sees: child",
      "and stores: child and parent",
      "status 0",
    ),
  },
  {
    scene: "through-exec",
    name: "the next program maps it anew",
    out: lines("the next program sees: before exec", "status 0"),
  },
  {
    scene: "without-calls",
    name: "two that wait for each other without a call",
    out: lines("both have waited, and the value is 42", "child: status 0", "status 0"),
  },
]
const caseOf = (program: string, { scene, name, out }: Scene): Case => ({
  name: `${program}: ${name}`,
  script: `${program} ${scene}; echo status $?`,
  out,
})
const cases: readonly Case[] = scenes.flatMap((scene) => {
  const both = PROGRAMS.map((program) => caseOf(program, scene))
  return scene.scene === PRIVATE ? both : both.map(notYet)
})
const sums = caseOf("share", {
  scene: "sums",
  name: "atomic sums of three processes",
  out: lines("60000 of 60000", "status 0"),
})
export default cases.concat(notYet(sums))
