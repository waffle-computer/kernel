/** Threads as a program sees them: how many there are, how they wait and end, and what they share with the first one. */
import { type Case, lines } from "../case.ts"

const NO_LIMIT = "Linux has no such limit"
const cases: readonly Case[] = [
  {
    name: "a program for threads that starts none runs, and can fork",
    script: "starts-none",
    out: lines("the child ends with 7, and the parent has 2"),
  },
  {
    name: "a lower limit refuses the next thread, and a higher one lets more start",
    script: "limits lowered",
    out: lines(
      "the limit: EAGAIN, some run: 1, with a higher one 3 more, then EAGAIN",
      "above the highest: EPERM, the wrong way round: EINVAL",
    ),
  },
  {
    name: "128 threads run beside the first, and one that ends makes room",
    script: "limits most",
    out: lines(
      "threads beside the first: 128, then EAGAIN",
      "one ends, and 100 follow in its place",
    ),
    fails: { linux: NO_LIMIT },
  },
  {
    name: "the number of processors is one that a program can use",
    script: "limits processors",
    out: lines("processors: 1"),
  },
  {
    name: "a trap in a thread ends the program as one in the first thread does",
    script: "ends trap",
    out: lines("a trap ends it: 1, and one of a thread does the same: 1"),
  },
  ...["first", "other"].map((who) => ({
    name: `the ${who} thread has broken its saved stack and forks: the program ends, and its child too`,
    script: `broken-stack ${who}`,
    out: lines("all have ended"),
    limitMs: 60_000,
  })),
  {
    name: "a thread that exits as it begins ends the program",
    script: "ends at-once",
    out: lines("threads that exit as they begin: 20 of 20 end the process"),
  },
  {
    name: "a thread that exits ends the first one that waits, and gives up its locks",
    script: "ends locks",
    out: lines("status 7, and the lock is free: 0"),
  },
  {
    name: "a wait on a word tells of another value and of its time",
    script: "waits answers",
    out: lines(
      "32 bits: another value, no time: time is over, 20 ms: time is over, not before: 1, nobody to wake: 0",
      "64 bits: another value, another value, no time: time is over, 20 ms: time is over, not before: 1, nobody to wake: 0",
    ),
  },
  {
    name: "a wait on a word without an end, or with one in 100 years, lasts until a wake",
    script: "waits long",
    out: lines(
      "32 bits: 3 of 3 sleep until somebody wakes them",
      "64 bits: 3 of 3 sleep until somebody wakes them",
    ),
  },
  {
    // The fault doesn't show in every run of `raise`. In `waits in-handler` it does, so that one comes first.
    name: "a handler that interrupts a wait can wait itself, and call raise",
    script: "waits in-handler && raise",
    out: lines(
      "the wait in the handler: woken, and the one around it ends too",
      "each handler came to its end: 1, and each raised its own signal: 1",
    ),
  },
  {
    name: "waits of 32 and 64 bits on one word are in one queue",
    script: "waits one-queue",
    out: lines("one is woken: 1, ends: 1, then all: 4, end: 4"),
  },
  {
    name: "of several threads that wait on a word, the first is woken first",
    script: "waits in-order",
    out: lines("each wake reaches the one that waits longest: 1"),
  },
]

const paused = [32, 64].map((bits): Case => ({
  name: `a thread sleeps on a word of ${bits} bits through stops and signals that do nothing`,
  script: `paused ${bits}`,
  out: lines(
    "it begins: b, stopped, continued, stopped, continued, it still sleeps: 1",
    "then it is woken: 1, with the blocked signal left: exited with 5",
  ),
}))

const lastWords = ["first", "second"].map((who): Case => ({
  name: `all that the ${who} thread printed before it ended the program arrives`,
  script: `last-words ${who} >out; echo $?; { last-words ${who}; echo; } | tail -n 2; tail -c 13 out; echo; wc -l <out | tr -d ' '`,
  out: lines(3, 19999, "the last word", "the last word", 20000),
}))

const BESIDE = [
  { scene: "sleeps", what: "one that sleeps", more: "" },
  { scene: "three", what: "three that sleep", more: "" },
  { scene: "often", what: "one that wakes all the time", more: "" },
  { scene: "writes", what: "one that writes to a file", more: ", the old threads are gone: 1" },
] as const
const replaced = BESIDE.flatMap(({ scene, what, more }) =>
  ["first", "second"].map((who): Case => ({
    name: `the ${who} thread starts another program beside ${what}`,
    script: `replace ${scene} ${who}`,
    out: lines(`the same process: 1${more}`),
    status: 42,
  })),
)
const numbers = ["first", "second"].map((who): Case => ({
  name: `the numbers of the old threads are gone from /proc when the ${who} thread starts another program`,
  script: `replace numbers ${who}`,
  out: lines(
    "threads in /proc: 4, the first among them: 1",
    "threads in /proc: 1, the first among them: 1",
    "threads in /proc: 2, the first among them: 1",
  ),
}))
const others: readonly Case[] = [
  {
    name: "a program that a second thread started has the terminal",
    argv: ["/tests/threads/replace", "terminal", "second"],
    async talk(terminal) {
      await terminal.see("a terminal: 1, in front: 1")
      await terminal.see("say it")
      await terminal.type("hello\r")
      await terminal.see("heard hello")
      if ((await terminal.ended()) !== 0) throw new Error("it ended with an error")
    },
  },
  {
    name: "a second thread starts a program while the first is in a handler, and the new one gets the next signal once",
    script: "replace handler",
    out: lines(
      "the old handler: h, the new program: n",
      "the new program's handler ran: 1",
      "exited with 0",
    ),
  },
  {
    name: "a thread and the first one have one place in /etc/hosts",
    script: "shared-files /etc/hosts",
    out: lines(
      "a file 1, of its size 1, the same by its name 1, its place 6, reads on 1",
      "the first thread moved it to 15, pread leaves it: 1, 17, pwrite EBADF, a copy moves both: 20 20",
      "the first thread goes on at 20: 1, at the end: 0",
    ),
  },
  {
    name: "a thread sees the /dev/null that the first one opened as the first does",
    script: "shared-files /dev/null",
    out: lines("/dev/null is a device 1, for both threads 1, by its name 1, write 3, read 0"),
  },
  {
    name: "the count of a named semaphore is in its file, for every process",
    script: "semaphores counts",
    out: lines(
      "in its file: 3, after a wait: 2",
      "one more in another process: EAGAIN, its own first one: 1, in the file: 1",
      "exited with 0",
      "the parent sees: 1, in the file: 1, unlink: 0, and it still works: 0",
    ),
    fails: { new: "there are no named semaphores yet" },
  },
  {
    name: "a thread that waits for a named semaphore hears that another one closed it",
    script: "semaphores closed",
    out: lines("close: 0", "the wait: EINVAL"),
    // See “Named semaphores” in docs/host-abi.md.
    fails: {
      linux: "there it is an error of the program, and the thread sleeps or crashes",
      new: "there are no named semaphores yet",
    },
  },
]

const MANY_MS = 60_000
const many: readonly Case[] = [
  {
    name: "128 threads wait for the same thing and all go on, again and again",
    script: "many waits",
    out: lines(
      "all wait and all go on: 128, 128, 128",
      "threads in /proc: 129, in the status: 129",
      "woken from one word: 128, and then nobody waits there: 0",
      "and when they have ended: 1, in the status: 1",
    ),
  },
  {
    name: "128 threads read from one pipe, and one write has a byte for each",
    script: "many reads",
    out: lines("read before the write: 0", "read after it: 128"),
  },
  {
    name: "each of 128 threads gets its own signal, and all stop, go on and end with their process",
    script: "many signals",
    out: lines("each has run its handler once: 128", "stopped, continued, ended by 15"),
  },
  {
    name: "a process with 128 threads ends or starts another program, and each time the next one has as many",
    script: "many ends",
    out: lines(
      ...["exit", "exit", "exit", "exec", "exec", "exec"].map(
        (how) => `${how}: 128 threads, exited with 7`,
      ),
    ),
  },
  {
    name: "a third program with many threads finds the table full, and goes on once another one has ended",
    script: "many full",
    out: lines(
      "the first: 128, then EAGAIN",
      "the second: 128, then EAGAIN",
      "the third: some, then EAGAIN",
      "one has ended, and the third has: 128, then EAGAIN",
    ),
    fails: { linux: NO_LIMIT },
  },
].map((one) => ({ ...one, limitMs: MANY_MS }))

const handlers = ["trap", "overflow", "exit"].map((ending): Case => ({
  name: `a handler's ${ending} ends the program in a wait on a word`,
  script: `handler-ends ${ending}`,
  out: lines(`${ending}: it ends so: 1, and as without a wait: 1`),
}))

export default cases.concat(paused, many, handlers, lastWords, replaced, numbers, others)
