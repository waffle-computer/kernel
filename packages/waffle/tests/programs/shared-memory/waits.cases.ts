/** Processes that wait for a word in shared memory. */
import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const PRIVATE = "waits: private memory at the same address"
const cases: readonly Case[] = [
  {
    name: "waits: another process wakes it",
    script: "waits woken; echo status $?",
    out: lines(
      "woken: 1",
      "one that sees what was stored before: status 0",
      "nobody is left: 0",
      "status 0",
    ),
  },
  {
    name: "waits: the same word at two addresses",
    script: "waits addresses; echo status $?",
    out: lines("at another address: 1", "woken: 1", "child: status 0", "status 0"),
    fails: { new: "the C library maps the same part of a file at the same address again" },
  },
  {
    name: "waits: how many are woken",
    script: "waits counted; echo status $?",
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
    name: "waits: the value is another one",
    script: "waits changed; echo status $?",
    out: lines(
      "another value: changed",
      "changed by the other one: changed",
      "child: status 0",
      "status 0",
    ),
  },
  {
    name: "waits: nobody comes",
    script: "waits late; echo status $?",
    out: lines(
      "nobody comes: late",
      "not too early: 1",
      "no time at all: late",
      "it waits no more: 0",
      "status 0",
    ),
  },
  {
    name: "waits: another word and another file",
    script: "waits other-places; echo status $?",
    out: lines("woken from elsewhere: 0", "child: status 0", "status 0"),
  },
  {
    name: PRIVATE,
    script: "waits private; echo status $?",
    out: lines("woken: 0, and the child was late: status 0", "status 0"),
  },
  {
    name: "waits: a killed one takes no wake",
    script: "waits killed; echo status $?",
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
    name: "waits: a signal in between",
    script: "waits handler; echo status $?",
    out: lines("the handler ran: 1", "child: status 0", "status 0"),
  },
  {
    name: "waits: threads and another process at one word",
    script: "waits threads; echo status $?",
    out: lines("woken: 3", "thread: yes", "thread: yes", "child: status 0", "status 0"),
  },
  {
    name: "waits: neither a name nor an open file",
    script: "waits without-file; echo status $?",
    out: lines("woken: 1", "child: status 0", "status 0"),
  },
]
export default cases.map((one) => (one.name === PRIVATE ? one : mapsFiles(one)))
