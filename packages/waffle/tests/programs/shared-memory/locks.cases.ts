/** Locks of the C library between processes. */
import { type Case, lines } from "../case.ts"
import { mapsFiles } from "./maps-files.ts"

const NOT_IN_LIBRARY = { new: "the C library answers EINVAL to pthread_mutexattr_setrobust" }

const cases: readonly Case[] = [
  {
    name: "locks: a mutex of three processes",
    script: "locks mutex; echo status $?",
    out: lines("child: status 0", "child: status 0", "child: status 0", "6000 of 6000", "status 0"),
  },
  {
    name: "locks: a recursive mutex that another process has",
    script: "locks recursive; echo status $?",
    out: lines(
      "while the other one has it twice: EBUSY",
      "once: EBUSY",
      "give back what the other one has: EPERM",
      "child: status 0",
      "no more: ok",
      "status 0",
    ),
    fails: {
      new: "both processes give their threads the same number, and the lock knows its owner by that",
    },
  },
  {
    name: "locks: two semaphores",
    script: "locks semaphore; echo status $?",
    out: lines("child: status 0", "afterwards: 0, 1", "status 0"),
  },
  {
    name: "locks: with a time limit",
    script: "locks limits; echo status $?",
    out: lines(
      "a semaphore that nobody posts: ETIMEDOUT",
      "without waiting: EAGAIN",
      "a condition: ETIMEDOUT",
      "status 0",
    ),
  },
  {
    name: "locks: one call wakes two processes",
    script: "locks condition; echo status $?",
    out: lines("waiting: 2", "child: status 0", "child: status 0", "left: 0", "status 0"),
  },
  {
    name: "locks: the owner of a robust mutex is killed",
    script: "locks robust; echo status $?",
    out: lines(
      "while the other one has it: EBUSY",
      "child: signal 9",
      "the lock: EOWNERDEAD",
      "what it was about can be put right: 1, ok",
      "and then it is a lock again: ok",
      "status 0",
    ),
    fails: NOT_IN_LIBRARY,
  },
  {
    name: "locks: the owner of a robust mutex exits",
    script: "locks robust-exit; echo status $?",
    out: lines(
      "while the other one has it: EBUSY",
      "the lock: EOWNERDEAD",
      "what it was about can be put right: 1, ok",
      "and then it is a lock again: ok",
      "child: status 0",
      "status 0",
    ),
    fails: NOT_IN_LIBRARY,
  },
]
export default cases.map(mapsFiles)
