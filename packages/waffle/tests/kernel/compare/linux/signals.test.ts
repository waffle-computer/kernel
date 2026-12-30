import { expect, test } from "bun:test"
import { Signal } from "../../../../kernel/tables/layout.ts"
import { unlike } from "./in-common.ts"
import { settledStatus, signalsOf } from "./look.ts"

const caller = { process: 0, pid: 2 }
const caught = { SigPnd: "0", ShdPnd: "0", SigBlk: "2", SigIgn: "0", SigCgt: "2" }
const afterReturn = "SigPnd:\t0\nShdPnd:\t0\nSigBlk:\t0\nSigIgn:\t0\nSigCgt:\t2\n"
const interrupt = 1 << Signal.INT

function observe(...snapshots: string[]) {
  const proc = (pid: number, file: string): string => {
    expect(pid).toBe(caller.pid)
    expect(file).toBe("status")
    const status = snapshots.shift()
    if (!status) throw new Error("waited past the last process state")
    return status
  }
  return settledStatus({ proc }, caller.pid)
}

test("a fatal group signal waits for exit even after Linux clears the thread's KILL", async () => {
  const { status, isOver } = await observe(
    "State:\tR (running)\nSigPnd:\t100\nShdPnd:\t2\nSigBlk:\t0\nPPid:\t7",
    "State:\tS (sleeping)\nSigPnd:\t0\nShdPnd:\t0\nSigBlk:\t0\nPPid:\t7",
    "State:\tZ (zombie)\nSigPnd:\t0\nShdPnd:\t2\nSigBlk:\t0\nPPid:\t1",
  )
  expect(isOver).toBe(true)
  expect(status.PPid).toBe("1")
})

test("an unblocked INT still being delivered is not a sleeping caller's final state", async () => {
  const { isOver } = await observe(
    "State:\tS (sleeping)\nSigPnd:\t0\nShdPnd:\t2\nSigBlk:\t0",
    "State:\tR (running)\nSigPnd:\t0\nShdPnd:\t0\nSigBlk:\t0",
    "State:\tZ (zombie)",
  )
  expect(isOver).toBe(true)
})

test("a blocked INT or a signal held by a stop can stay pending", async () => {
  const blocked = await observe("State:\tS (sleeping)\nSigPnd:\t0\nShdPnd:\t2\nSigBlk:\t2")
  const stopped = await observe("State:\tT (stopped)\nSigPnd:\t0\nShdPnd:\t2\nSigBlk:\t0")
  expect(blocked.isOver).toBe(false)
  expect(stopped.isOver).toBe(false)
  expect(blocked.status.ShdPnd).toBe("2")
  expect(stopped.status.ShdPnd).toBe("2")
})

test("the comparison still rejects an intermediate signal state in Waffle", () => {
  const linux = ["child 1: state runs → over with signal INT"]
  const pending = ["child 1: pending none → KILL", "child 1: shared none → INT"]
  expect(unlike(pending, linux)).toEqual({ calls: [], here: pending, onLinux: linux })
})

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
