import { afterAll, expect, test } from "bun:test"
import { GONE } from "../../../kernel/abi/calls.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { SILENT_CHILD } from "../callers.ts"
import { Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { forkProcess } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("the child handler can decline both waits and stop notifications", () => {
  const { by, kernel, seat } = makeWorld()
  const { slot } = seat.proc
  const flags = () => [kernel.proc(slot, P.NoChildWait), kernel.proc(slot, P.NoChildStop)]
  by.setSignal(seat.proc, Signal.CHLD, SILENT_CHILD)
  expect(flags()).toEqual([1, 1])
  expect(by.call(seat.proc, "signal", Signal.CHLD, SignalMode.QUERY)).toBe(SignalMode.HANDLE)
  by.setSignal(seat.proc, Signal.CHLD, SignalMode.DEFAULT)
  expect(flags()).toEqual([0, 0])
})

test("a session starts in the child selected by the caller", () => {
  const { by, kernel, seat } = makeWorld()
  const parent = seat.proc
  by.expectSessionLeader(parent)
  const slot = forkProcess(kernel, parent.slot)
  expect(slot).toBeGreaterThanOrEqual(0)
  const shell = makeTask(slot, kernel.proc(slot, P.Pid))
  try {
    by.expectSessionLeader(shell)
    throw new Error("the child already leads a session")
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(`process ${shell.pid} does not lead its session and group`)
  }
  by.beginSession(shell)
  expect(kernel.proc(slot, P.Session)).toBe(shell.pid)
  expect(seat.proc).toBe(parent)
  try {
    by.beginSession(shell)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(`setsid for ${shell.pid}: ${-Errno.PERM}`)
    expect(kernel.proc(slot, P.Session)).toBe(shell.pid)
    return
  }
  throw new Error("a session leader started another session")
})

test("the parent puts two children in the first child's group", () => {
  const { by, kernel, seat } = makeWorld()
  const parent = seat.proc
  const first = forkProcess(kernel, parent.slot)
  const second = forkProcess(kernel, parent.slot)
  expect(first).toBeGreaterThanOrEqual(0)
  expect(second).toBeGreaterThanOrEqual(0)
  const group = kernel.proc(first, P.Pid)
  by.setGroup(parent, group, group)
  by.setGroup(parent, kernel.proc(second, P.Pid), group)
  expect(kernel.proc(first, P.Group)).toBe(group)
  expect(kernel.proc(second, P.Group)).toBe(group)
})

test("restoring the default action with a pending fatal signal ends the caller", () => {
  const { by, kernel, seat, signals } = makeWorld()
  const caller = seat.proc
  by.setSignal(caller, Signal.INT, SignalMode.HANDLE)
  signals.kill(caller.pid, Signal.INT)
  expect(kernel.proc(caller.slot, P.Kill)).toBe(0)
  expect(by.changeSignal(caller, Signal.INT, SignalMode.DEFAULT)).toBe(GONE)
  expect(kernel.proc(caller.slot, P.Kill)).toBe(Signal.INT)
  expect(seat.proc).toBe(caller)
})
