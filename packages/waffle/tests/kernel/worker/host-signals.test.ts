import { afterAll, expect, spyOn, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { P, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { isInRust } from "../core/files.ts"
import { forkProcess } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a blocked process signal keeps its origin until a handler takes it", () => {
  const { by, seat, signals } = makeWorld()
  const { slot, pid } = seat.proc
  expect(by.call(seat.proc, "signal", Signal.INT, SignalMode.HANDLE)).toBe(0)
  const blocked = 1 << Signal.INT
  signals.changeMask(slot, MaskChange.Block, blocked)
  expect(signals.kill(pid, Signal.INT)).toBe(0)
  expect(signals.takeClaim(slot)).toBeUndefined()
  signals.changeMask(slot, MaskChange.Unblock, blocked)
  expect(signals.takeClaim(slot)).toEqual({ signal: Signal.INT, isFromThread: false })
  expect(signals.claimSignal(slot)).toBe(0)
})

test("a process and a group signal each reach the child in its own session", () => {
  const { by, kernel, seat, signals } = makeWorld()
  const parent = seat.proc
  const slot = forkProcess(kernel, parent.slot)
  expect(slot).toBeGreaterThanOrEqual(0)
  const child = makeTask(slot, kernel.proc(slot, P.Pid))
  expect(by.call(child, "setsid")).toBe(child.pid)
  expect(by.call(child, "signal", Signal.INT, SignalMode.HANDLE)).toBe(0)
  expect(signals.kill(child.pid, Signal.INT, parent.slot)).toBe(0)
  expect(signals.claimSignal(slot)).toBe(Signal.INT)
  expect(signals.claimSignal(slot)).toBe(0)
  expect(signals.killGroup(child.pid, Signal.INT)).toBe(0)
  expect(signals.claimSignal(slot)).toBe(Signal.INT)
  expect(signals.claimSignal(parent.slot)).toBe(0)
})

test("entering and leaving a critical section updates the caller's depth", () => {
  const { kernel, seat, signals } = makeWorld()
  const { slot } = seat.proc
  for (const [entering, depth] of [
    [true, 1],
    [true, 2],
    [false, 1],
    [false, 0],
  ] as const) {
    expect(signals.critical(slot, entering)).toBe(true)
    expect(kernel.proc(slot, P.Critical)).toBe(depth)
  }
})

function expectRefusal(work: () => number, message: string): void {
  try {
    work()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    expect(error.constructor).toBe(Error)
    expect(error.message).toBe(message)
    return
  }
  throw new Error("the refused signal succeeded")
}

const inRust = test.skipIf(!isInRust())
inRust("a refused process signal cannot go to the other host", () => {
  const { kernel, seat, signals } = makeWorld()
  const { slot, pid } = seat.proc
  const refused = spyOn(kernel.core!, "kill").mockReturnValueOnce(undefined)
  try {
    expectRefusal(() => signals.kill(pid, Signal.INT, slot), "the host did not signal the process")
  } finally {
    refused.mockRestore()
  }
})

inRust("a refused group signal cannot go to the other host", () => {
  const { kernel, seat, signals } = makeWorld()
  const group = kernel.proc(seat.proc.slot, P.Group)
  const refused = spyOn(kernel.core!, "signalGroup").mockReturnValueOnce(undefined)
  try {
    expectRefusal(() => signals.killGroup(group, Signal.INT), "the host did not signal the group")
  } finally {
    refused.mockRestore()
  }
})

test("a saved wait restores the original mask and keeps thread signals separate", () => {
  const { kernel, seat, by, signals, programs } = makeWorld()
  const { slot } = seat.proc
  const thread = kernel.proc(slot, P.Thread)
  const other = programs.spawnThread(slot, 7, 24)
  expect(other).not.toBe(thread)
  const held = 1 << Signal.INT
  by.setSignal(seat.proc, Signal.INT, SignalMode.HANDLE)
  signals.changeMask(slot, MaskChange.Set, held)
  signals.suspend(slot, 0)
  expect(kernel.proc(slot, P.SavedMask)).toBe(held)
  expect(kernel.proc(slot, P.Blocked)).toBe(0)
  signals.setSuspended(slot, false, 0)
  expect(kernel.proc(slot, P.Suspended)).toBe(0)
  signals.setSuspended(slot, true, held)
  signals.endSuspend(slot)
  expect(kernel.proc(slot, P.Blocked)).toBe(held)
  signals.tell(kernel.threadOf(slot, other), thread, Signal.INT)
  expect(signals.takeClaim(slot)).toBeUndefined()
  signals.changeMask(slot, MaskChange.Unblock, held)
  expect(signals.takeClaim(slot)).toEqual({ signal: Signal.INT, isFromThread: true })
  expect(signals.takeClaim(slot)).toBeUndefined()
})

// Rust uses the target of the send even if the recipient is the only thread left.
inRust("a signal to the only thread keeps its thread origin", () => {
  const { kernel, seat, by, signals } = makeWorld()
  const { slot } = seat.proc
  by.setSignal(seat.proc, Signal.INT, SignalMode.HANDLE)
  signals.tell(slot, kernel.proc(slot, P.Thread), Signal.INT)
  expect(signals.takeClaim(slot)).toEqual({ signal: Signal.INT, isFromThread: true })
})
