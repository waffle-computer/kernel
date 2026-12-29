import { expect, test } from "bun:test"
import { Signal } from "../../core.ts"
import { signalsOf } from "./look.ts"

const caller = { process: 0, pid: 2 }
const caught = { SigPnd: "0", ShdPnd: "0", SigBlk: "2", SigIgn: "0", SigCgt: "2" }
const afterReturn = "SigPnd:\t0\nShdPnd:\t0\nSigBlk:\t0\nSigIgn:\t0\nSigCgt:\t2\n"
const interrupt = 1 << Signal.INT

test("a handler records INT and returns before the observer reads the program mask", () => {
  let handled = 0
  const signals = signalsOf(
    {
      isFree: () => true,
      awaitReady(process) {
        expect(process).toBe(caller.process)
        handled = interrupt
      },
      proc(pid) {
        expect(pid).toBe(caller.pid)
        expect(handled).toBe(interrupt)
        return afterReturn
      },
      handledBy: () => handled,
    },
    caller,
    caught,
  )
  expect(signals).toEqual({ shared: "INT", caught: "INT" })
})

test("a caught signal can also be deliberately blocked", () => {
  const signals = signalsOf(
    {
      isFree: () => true,
      awaitReady() {},
      proc: () => "SigPnd:\t0\nShdPnd:\t2\nSigBlk:\t2\nSigIgn:\t0\nSigCgt:\t2\n",
      handledBy: () => 0,
    },
    caller,
    caught,
  )
  expect(signals).toEqual({ blocked: "INT", shared: "INT", caught: "INT" })
})

test("a process already waiting for a reply keeps its own request", () => {
  const unexpected = (): never => {
    throw new Error("queried a process with a call in progress")
  }
  const signals = signalsOf(
    {
      isFree: () => false,
      awaitReady: unexpected,
      proc: unexpected,
      handledBy: () => 0,
    },
    caller,
    caught,
  )
  expect(signals).toEqual({ blocked: "INT", caught: "INT" })
})
