/** An engine asks now and then whether to stop, and nothing else interrupts it. Others have their turns all the same. */
import { type Case, lines } from "../case.ts"

/** The shell needs a turn for each command, beside the engine. */
const BESIDE = "for i in 1 2 3; do sleep 0.1; echo $i; done"

const cases: readonly Case[] = [
  {
    name: "others run while an engine computes, and a signal ends it",
    script: `engine 0 & ${BESIDE}; kill $!; wait $!; echo $?`,
    out: lines(1, 2, 3, 143),
  },
  {
    name: "the same while a signal waits that the engine takes later",
    script: `engine 0 signal & ${BESIDE}; kill -9 $!; wait $!; echo $?`,
    out: lines(1, 2, 3, 137),
  },
  {
    name: "a signal is still there after many questions whether to stop",
    script: "engine 50000 signal; engine 50000",
    out: lines("took signal 10", "took signal 0"),
  },
  {
    name: "a program that nobody has prepared has children while its thread computes",
    script: "forks",
    out: lines("20 of 20 children are right, and the thread counted: 1"),
  },
]
export default cases
