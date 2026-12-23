/** Processes that wait for a word in shared memory. */
import { type Case, lines } from "../case.ts"

const cases: readonly Case[] = [
  {
    name: "wait: another process wakes it",
    script: "wait woken; echo status $?",
    out: lines(
      "woken: 1",
      "one that sees what was stored before: status 0",
      "nobody is left: 0",
      "status 0",
    ),
  },
  {
    name: "wait: the same word at two addresses",
    script: "wait addresses; echo status $?",
    out: lines("at another address: 1", "woken: 1", "child: status 0", "status 0"),
  },
  {
    name: "wait: how many are woken",
    script: "wait counted; echo status $?",
    out: lines(
      "one at a time: 1, 1",
      "the others: 2",
      "child: status 0",
      "child: status 0",
      "child: status 0",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "wait: the value is another one",
    script: "wait changed; echo status $?",
    out: lines(
      "another value: changed",
      "changed by the other one: changed",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "wait: nobody comes",
    script: "wait late; echo status $?",
    out: lines(
      "nobody comes: late",
      "not too early: 1",
      "no time at all: late",
      "it waits no more: 0",
      "status 0",
    ),
  },
  {
    name: "wait: another word and another file",
    script: "wait other-places; echo status $?",
    out: lines("woken from elsewhere: 0", "child: status 0", "status 0"),
  },
  {
    name: "wait: private memory at the same address",
    script: "wait private; echo status $?",
    out: lines("woken: 0, and the child was late: status 0", "status 0"),
  },
  {
    name: "wait: a killed one takes no wake",
    script: "wait killed; echo status $?",
    out: lines(
      "first: signal 9",
      "nobody waits: 0",
      "woken: 1",
      "second: status 0",
      "both had come: 2",
      "status 0",
    ),
  },
  {
    name: "wait: a signal in between",
    script: "wait handler; echo status $?",
    out: lines("the handler ran: 1", "child: status 0", "status 0"),
  },
  {
    name: "wait: threads and another process at one word",
    script: "wait threads; echo status $?",
    out: lines("woken: 3", "thread: yes", "thread: yes", "child: status 0", "status 0"),
  },
  {
    name: "wait: neither a name nor an open file",
    script: "wait without-file; echo status $?",
    out: lines("woken: 1", "child: status 0", "status 0"),
  },
]
export default cases
