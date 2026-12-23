/** Process number 1 and the end of the system. One thread plays all Workers. */
import { expect, test } from "bun:test"
import { RebootCommand } from "../../../packages/waffle/core/control/boot-types.ts"
import { SignalMode } from "../../abi/wire.ts"
import { stopByForce, whenOver } from "../over.ts"
import { endEverybody, INIT_PID, Over, parentPid, programsLeft } from "./first.ts"
import { Kernel, WaitFor } from "./kernel.ts"
import { Errno, exited, G, NONE, P, PAGE_OWNER, ProcState, ROOT_UID, Signal, signaled, USER, WOULD_BLOCK } from "./layout.ts"
import { kernelLayout, newMemory } from "./memory.ts"

const HOME = 0
const FAILED = 3
const TERM = 15

/** A page's own process and, with `isBooted`, process number 1 as its child. */
function scene(isBooted = true) {
  const at = kernelLayout()
  const memory = newMemory(at)
  const kernel = new Kernel(memory, at, HOME)
  const page = new Kernel(memory, at, PAGE_OWNER)
  const host = kernel.createHost(HOME)
  for (const field of [P.Uid, P.Gid]) kernel.setProc(host, field, USER)
  const init = kernel.fork(host)
  if (isBooted) expect(kernel.beFirst(init)).toBe(0)
  const child = (parent: number): number => {
    const slot = kernel.fork(parent)
    expect(slot).toBeGreaterThanOrEqual(0)
    return slot
  }
  const killer = (slot: number): number => kernel.proc(slot, P.Kill)
  const state = (slot: number): ProcState => kernel.proc(slot, P.State)
  /** What `wait` answers for any child. */
  const collected = (slot: number): number[] => {
    const out = new Int32Array(2)
    const errno = kernel.wait(slot, WaitFor.Any, 0, true, out)
    return errno < 0 ? [errno] : Array.from(out)
  }
  /** What a process's own Worker does when it finds the mark. */
  const leave = (slot: number): void => kernel.end(slot, signaled(killer(slot)))
  return { kernel, page, host, init, child, killer, state, collected, leave }
}

test("process number 1 has its number, its own group and session, and no parent", () => {
  const { kernel, init, child } = scene()
  expect([P.Pid, P.Group, P.Session].map((field) => kernel.proc(init, field))).toEqual([INIT_PID, INIT_PID, INIT_PID])
  expect(parentPid(kernel, init)).toBe(0)
  expect(kernel.find(INIT_PID)).toBe(init)
  expect(parentPid(kernel, child(init))).toBe(INIT_PID)
  expect(kernel.beFirst(child(init))).toBe(-Errno.EXIST)
  expect(kernel.audit(true)).toEqual([])
})

test("whoever loses the parent belongs to process number 1 at once, also one that has ended", () => {
  const { kernel, init, child, state, collected } = scene()
  const parent = child(init)
  const [runs, ended] = [child(parent), child(parent)]
  const [parentNumber, endedNumber] = [parent, ended].map((slot) => kernel.proc(slot, P.Pid))
  kernel.end(ended, exited(FAILED))
  expect(state(ended)).toBe(ProcState.Zombie)
  const seen = kernel.proc(init, P.Wake)
  kernel.end(parent, exited(0))
  expect(parentPid(kernel, runs)).toBe(INIT_PID)
  expect(kernel.proc(init, P.Wake)).not.toBe(seen)
  expect([collected(init), collected(init)].sort(([a], [b]) => a! - b!)).toEqual([[parentNumber!, exited(0)], [endedNumber!, exited(FAILED)]])
  expect(collected(init)).toEqual([WOULD_BLOCK])
  kernel.end(runs, exited(0))
  expect(collected(init)[1]).toBe(exited(0))
  expect(collected(init)).toEqual([-Errno.CHILD])
  expect(kernel.audit(true)).toEqual([])
})

test("without a process number 1, orphans are nobody's and are told that they have one", () => {
  const { kernel, init, child, state } = scene(false)
  const [runs, ended] = [child(init), child(init)]
  kernel.end(ended, exited(0))
  kernel.end(init, exited(0))
  expect(parentPid(kernel, runs)).toBe(INIT_PID)
  expect(kernel.proc(runs, P.Parent)).toBe(NONE)
  expect(state(ended)).toBe(ProcState.Free)
  expect(kernel.words[G.Over]).toBe(Over.NO)
})

for (const signal of [TERM, Signal.KILL, Signal.STOP]) test(`signal ${signal} does nothing to process number 1`, () => {
  const { kernel, init, child, killer } = scene()
  expect(kernel.kill(INIT_PID, signal, child(init))).toBe(0)
  expect(kernel.kill(INIT_PID, signal)).toBe(0)
  expect([killer(init), kernel.proc(init, P.Stopped)]).toEqual([0, 0])
})
test("process number 1 gets the signals that it handles", () => {
  const { kernel, init } = scene()
  kernel.dispose(init, TERM, SignalMode.HANDLE as number, false)
  expect(kernel.kill(INIT_PID, TERM)).toBe(0)
  expect(kernel.deliverable(init)).toBe(true)
})

test("a signal to everybody spares the one who sends it, number 1, the page's own and what belongs to others", () => {
  const { kernel, host, init, child, killer } = scene()
  const [sender, mine, theirs] = [child(init), child(init), child(init)]
  const grandchild = child(mine)
  kernel.setProc(theirs, P.Uid, ROOT_UID)
  expect(kernel.signalEverybody(0, sender)).toBe(0)
  expect(killer(mine)).toBe(0)
  expect(kernel.signalEverybody(TERM, sender)).toBe(0)
  expect([host, init, sender, theirs].map(killer)).toEqual([0, 0, 0, 0])
  expect([mine, grandchild].map(killer)).toEqual([TERM, TERM])
  for (const slot of [grandchild, mine]) kernel.end(slot, signaled(TERM))
  // Nobody is left whom it may signal: the other two have ended, and not all of them were collected.
  expect(kernel.signalEverybody(TERM, sender)).toBe(-Errno.SRCH)
})

const ENDS = [[RebootCommand.AUTOBOOT, "reboot"], [RebootCommand.POWER_OFF, "poweroff"], [RebootCommand.HALT_SYSTEM, "halt"]] as const
for (const [command, action] of ENDS) test(`${action} ends everybody, and the page learns it`, async () => {
  const { kernel, page, init, child, killer, leave } = scene()
  const slots = [init, child(init), child(init)]
  const over = whenOver(page)
  // libc passes it as a signed number.
  expect(kernel.reboot(command | 0)).toBe(0)
  expect(slots.map(killer)).toEqual([Signal.KILL, Signal.KILL, Signal.KILL])
  expect(kernel.reboot(command)).toBe(-Errno.BUSY)
  expect(kernel.fork(slots[1]!)).toBe(-Errno.AGAIN)
  slots.forEach(leave)
  expect(await over).toEqual({ outcome: { kind: "power-action", action }, left: 0 })
  expect(kernel.audit(true)).toEqual([])
})
test("reboot refuses other commands, and without a process number 1 it isn't there", () => {
  const { kernel } = scene()
  expect(kernel.reboot(0xdeadbeef | 0)).toBe(-Errno.INVAL)
  const { kernel: library, init } = scene(false)
  expect(library.reboot(RebootCommand.POWER_OFF)).toBe(-Errno.NOSYS)
  expect(library.signalEverybody(TERM, init)).toBe(-Errno.NOSYS)
  expect(library.words[G.Over]).toBe(Over.NO)
})

for (const [status, exit] of [[exited(FAILED), { kind: "exited", code: FAILED, status: FAILED }], [signaled(Signal.SEGV), { kind: "signaled", code: Signal.SEGV, status: 128 + Signal.SEGV }]] as const) test(`the end of process number 1 with status ${status} ends everybody`, async () => {
  const { kernel, page, init, child, killer, leave } = scene()
  const parent = child(init)
  const slots = [child(parent), parent]
  kernel.end(init, status)
  expect(slots.map(killer)).toEqual([Signal.KILL, Signal.KILL])
  slots.forEach(leave)
  expect(await whenOver(page)).toEqual({ outcome: { kind: "init-exited", exit }, left: 0 })
  expect(kernel.audit(true)).toEqual([])
})

test("the page ends the others when the Worker that began with it is gone", async () => {
  const { kernel, page, init, child, killer, leave } = scene()
  const slot = child(init)
  // As if it had ended right after it had said why.
  kernel.update(() => {
    kernel.set(G.Over, Over.RESTART)
    kernel.wakes.push(G.OverWake)
  })
  expect(killer(slot)).toBe(0)
  const over = whenOver(page)
  while (killer(slot) === 0) await Bun.sleep(10)
  ;[slot, init].forEach(leave)
  expect((await over).left).toBe(0)
})
test("the page waits only for so long, and says how many are left", async () => {
  const { kernel, page, init, child } = scene()
  child(init)
  kernel.reboot(RebootCommand.HALT_SYSTEM)
  expect((await whenOver(page, 1)).left).toBe(2)
  kernel.update(() => endEverybody(kernel))
  expect(programsLeft(kernel)).toBe(2)
})
test("the page can end everybody itself, and what ended the system before counts", async () => {
  const { kernel, page, init, killer, leave } = scene()
  await stopByForce(page)
  expect(killer(init)).toBe(Signal.KILL)
  leave(init)
  expect(await whenOver(page)).toEqual({ outcome: { kind: "stopped" }, left: 0 })
  expect(kernel.audit(true)).toEqual([])
  const { kernel: second, page: secondPage, init: secondInit } = scene()
  second.reboot(RebootCommand.HALT_SYSTEM)
  second.end(secondInit, signaled(Signal.KILL))
  await stopByForce(secondPage)
  expect((await whenOver(secondPage)).outcome).toEqual({ kind: "power-action", action: "halt" })
})
