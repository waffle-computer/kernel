/**
 * `fork_call`: a child begins in a function of its own, in a copy of the memory, and only the thread that asked for it is there.
 * On Linux the same programs `fork`.
 */
import { type Case, lines } from "../case.ts"

const RIGHT = "exited with 3"
const COPIED = lines(
  "the child finds what its parent had: 1, is its child: 1, threads: 1",
  "the child exited with 7, and its parent has what it had: 1",
)
const GOES_ON = "20 of 20 children are right, and the thread goes on after each"
const cases: readonly Case[] = [
  {
    name: "a child has the stack, the thread-local and all other data of its parent, and changes only its own",
    script: "child copy",
    out: COPIED,
  },
  {
    name: "the child of another thread has what belongs to that one",
    script: "child copy-in-thread",
    out: COPIED,
  },
  {
    name: "a child leads a session or a group, moves its output and its folder, and runs another program",
    script: "child execs",
    out: lines(
      "setsid: leads its session: 1, its group: 1, in /tmp",
      "exited with 0",
      "setpgid: leads its session: 0, its group: 1, in /tmp",
      "exited with 0",
      "the parent is still in /work",
    ),
  },
  {
    name: "a child whose program isn't there goes on and says so",
    script: "child exec-fails",
    out: lines("exec: ENOENT, exited with 127"),
  },
  {
    name: "a child that runs no other program ends like any process",
    script: "child ends",
    out: lines(
      `returns: ${RIGHT}`,
      "_exit: exited with 4",
      "computes: exited with 5",
      "kills itself: ended by 15",
      "is killed: ended by 9",
      "another child: ECHILD",
    ),
  },
  {
    name: "a trap ends the child, and its parent goes on",
    script: "child trap",
    out: lines("traps: exited with 1"),
    fails: { linux: "there a trap is a signal" },
  },
  {
    name: "a handler gets no child, and the program does afterwards",
    script: "child handler",
    out: lines("in a handler: ENOSYS, after it: exited with 6"),
    fails: { linux: "`fork` works in a handler" },
  },
  {
    name: "a child has the handlers of its parent and the mask of the thread that asked, and no signal waits for it",
    script: "signals inherited",
    out: lines(
      "its child: handler 1, SIGTTIN ignored 1, blocked 1 0, pending 0 0",
      "a handler ran 0 times, then 1",
      "the parent: handler 1, SIGTTIN ignored 1, blocked 1 0, pending 1 0",
      "the child was right: 1",
      "its child: handler 1, SIGTTIN ignored 1, blocked 1 1, pending 0 0",
      "a handler ran 0 times, then 1",
      "the thread: handler 1, SIGTTIN ignored 1, blocked 1 1, pending 1 1",
      "the child was right: 1",
      "the parent: handler 1, SIGTTIN ignored 1, blocked 1 0, pending 1 0",
    ),
  },
  {
    name: "a signal for the whole group that comes meanwhile reaches the parent and the child once",
    script: "signals meanwhile",
    out: lines("100 of 100 children and their parent 100 times got it once"),
    limitMs: 60_000,
  },
  {
    name: "a child has children of both kinds, and threads",
    script: "again",
    out: lines(
      "the child of the child: own 2, data 2",
      "its child exited with 2",
      "a forked one: own 2, data 4",
      "the child of the forked one: own 2, data 4",
      "its child exited with 4",
      "a thread of the forked one: own 5, data 5",
      "the child of the thread: own 5, data 5",
      "its child exited with 5",
      "the forked one exited with 5",
      "a thread: own 5, data 4",
      "the child of the thread: own 5, data 4",
      "its child exited with 4",
      "one that is forked after it: own 2, data 4",
      "it exited with 4",
      "the child: own 2, data 4",
      "the child exited with 4",
      "its parent: own 1, data 1",
    ),
  },
  ...["", " in-thread"].map((way) => ({
    name: `a thread that never asks the kernel stands still for each copy${way && ", also when another thread asks"}`,
    script: `siblings computing${way}`,
    out: lines(GOES_ON),
  })),
  {
    name: "two threads have children at the same time while a third one computes",
    script: "siblings both",
    out: lines(...Array<string>(2).fill(GOES_ON)),
  },
  {
    name: "200 children while three threads take memory",
    script: "siblings allocating",
    out: lines("200 of 200 children are right, and what 3 threads have taken"),
    limitMs: 120_000,
  },
  {
    name: "a program is killed while it has one child after the other",
    script: "interrupted killed",
    out: lines("25 of 25 are killed, all of theirs end, and there is ECHILD"),
    limitMs: 60_000,
  },
  {
    name: "a program is stopped again and again while it has one child after the other",
    script: "interrupted stopped",
    out: lines("it was stopped: 1, all others spoke: 1, it exited with 3"),
    limitMs: 60_000,
  },
  {
    name: "without room for a process a program hears it each time, and as many come afterwards",
    script: "no-room processes",
    out: lines("EAGAIN, as many each time: 1, all of them right: 1", "the thread goes on: 1"),
  },
  {
    name: "without room for a memory a program hears it each time, and as many come afterwards",
    script: "no-room memories",
    out: lines("ENOMEM, as many each time: 1, all of them right: 1", "the thread goes on: 1"),
    fails: { linux: "it has room for all of them" },
  },
  {
    name: "a program whose stack is nearly full gets a child, or its stack ends it",
    script: "full-stack",
    out: lines(
      "without a child it ended by 11",
      "some get a child: 1, all others are ended by their stack: 1",
      `and then one ${RIGHT}`,
    ),
    limitMs: 60_000,
  },
  {
    name: "a child that borrows its parent's memory has a child with a memory of its own",
    script: "borrows",
    out: lines("the child of the one that borrows is right: 1", "its parent has what it wrote: 1"),
  },
]
export default cases
