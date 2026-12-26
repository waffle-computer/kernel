/**
 * A signal for the process has come, and a thread that let it through stops doing so. Then its handler has run before, or
 * another thread that lets it through is woken for it.
 */
import { afterAll, expect, test } from "bun:test"
import { SLOW } from "../../../kernel/abi/gate.ts"
import { Disposition, Files, Kernel, MaskChange, P, THREAD_OVER, makeFast } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import {
  FIRST,
  type Scene,
  type Thread,
  CONT,
  SECOND,
  STOP,
  USR1,
  USR2,
  bits,
  dispose,
  mask,
  scene,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

/** The second and the third thread let a caught signal through, and the first one doesn't. */
function caught(): Scene {
  const all = scene()
  dispose(all, USR1, Disposition.Handle)
  mask(all.first, USR1)
  return all
}
const wakesOf = ({ page }: Scene, { slot }: Thread): number => page.proc(slot, P.Wake)
/** Who got the signal just now. The kernel wakes only that one. */
function takerOf(all: Scene, send: () => void): { taker: Thread; sleeper: Thread } {
  const { second, third } = all
  const before = wakesOf(all, second)
  send()
  const isSecond = wakesOf(all, second) !== before
  return isSecond ? { taker: second, sleeper: third } : { taker: third, sleeper: second }
}

const HOLDS: Readonly<Record<string, (thread: Thread) => void>> = {
  "blocks it": ({ kernel, slot }) => kernel.changeMask(slot, MaskChange.Block, bits(USR1)),
  "waits with another mask": ({ kernel, slot }) => void kernel.suspend(slot, bits(USR1)),
  "says that it ends": ({ kernel, slot }) => kernel.hideThread(slot),
  "is gone": ({ kernel, slot }) => kernel.end(slot, THREAD_OVER),
}
for (const [name, hold] of Object.entries(HOLDS))
  test(`the thread that was to take a signal ${name}, and another one is woken for it`, () => {
    const all = caught()
    const { taker, sleeper } = takerOf(all, () => void all.starter.kill(all.pid, USR1))
    const before = wakesOf(all, sleeper)
    hold(taker)
    expect(wakesOf(all, sleeper)).not.toBe(before)
    expect(sleeper.kernel.deliverable(sleeper.slot)).toBe(true)
    expect(sleeper.kernel.claimSignal(sleeper.slot)).toBe(USR1)
  })
test("another thread is woken for a signal that comes as a wait ends, whose old mask holds it back", () => {
  const all = caught()
  const send = () => void all.starter.kill(all.pid, USR1)
  const { taker, sleeper } = takerOf(all, send)
  taker.kernel.claimSignal(taker.slot)
  mask(taker, USR1)
  taker.kernel.suspend(taker.slot, 0)
  const before = wakesOf(all, sleeper)
  send()
  expect(wakesOf(all, sleeper)).toBe(before)
  taker.kernel.endSuspend(taker.slot)
  expect(taker.kernel.deliverable(taker.slot)).toBe(false)
  expect(wakesOf(all, sleeper)).not.toBe(before)
  expect(sleeper.kernel.claimSignal(sleeper.slot)).toBe(USR1)
})
test("another thread is woken for the second of two signals that the handler of the first holds back", () => {
  const all = caught()
  dispose(all, USR2, Disposition.Handle)
  mask(all.first, USR1, USR2)
  const { taker, sleeper } = takerOf(all, () => {
    all.starter.kill(all.pid, USR1)
    all.starter.kill(all.pid, USR2)
  })
  const before = wakesOf(all, sleeper)
  // As the C library runs a handler.
  taker.kernel.critical(taker.slot, 1)
  const first = taker.kernel.claimSignal(taker.slot)
  taker.kernel.changeMask(taker.slot, MaskChange.Block, bits(USR1, USR2))
  taker.kernel.critical(taker.slot, -1)
  expect(wakesOf(all, sleeper)).not.toBe(before)
  const taken = [first, sleeper.kernel.claimSignal(sleeper.slot)]
  expect(new Set(taken)).toEqual(new Set([USR1, USR2]))
})
test("nobody is woken when a thread blocks a signal that has not come", () => {
  const all = caught()
  const { second, third } = all
  all.starter.kill(all.pid, USR1)
  const before = wakesOf(all, third)
  second.kernel.changeMask(second.slot, MaskChange.Block, bits(USR2))
  expect(wakesOf(all, third)).toBe(before)
})

test("a wait holds signals back when its mask lets none of those through that are due", () => {
  const all = caught()
  const { slot, kernel } = all.second
  dispose(all, USR2, Disposition.Handle)
  expect(kernel.wouldHoldBack(slot, -1)).toBe(false)
  all.starter.kill(all.pid, USR1)
  expect(kernel.wouldHoldBack(slot, bits(USR1))).toBe(true)
  expect(kernel.wouldHoldBack(slot, 0)).toBe(false)
  all.starter.kill(all.pid, USR2)
  expect(kernel.wouldHoldBack(slot, bits(USR1))).toBe(false)
  expect(kernel.wouldHoldBack(slot, bits(USR1, USR2))).toBe(true)
  kernel.critical(slot, 1)
  expect(kernel.wouldHoldBack(slot, -1)).toBe(false)
})
test("nothing is held back while the process is stopped, whatever the mask is", () => {
  const all = caught()
  const { slot, kernel } = all.second
  expect(kernel.wouldHoldBack(slot)).toBe(false)
  all.starter.kill(all.pid, USR1)
  all.starter.kill(all.pid, STOP)
  expect(kernel.deliverable(slot)).toBe(false)
  expect(kernel.wouldHoldBack(slot)).toBe(true)
  expect(kernel.wouldHoldBack(slot, 0)).toBe(true)
  all.starter.kill(all.pid, CONT)
  expect(kernel.deliverable(slot)).toBe(true)
  expect(kernel.wouldHoldBack(slot, 0)).toBe(false)
})
test("a signal is seen also when the process goes on in the middle of that look", () => {
  const all = caught()
  const { page, starter, pid, second } = all
  class GoesOn extends Kernel {
    override isStopped(slot: number): boolean {
      starter.kill(pid, CONT)
      return super.isStopped(slot)
    }
  }
  starter.kill(pid, USR1)
  starter.kill(pid, STOP)
  const kernel = new GoesOn(page.memory, page.at, SECOND)
  expect(kernel.wouldHoldBack(second.slot)).toBe(true)
})

/** Where the program has a mask, and how much memory it has. */
const [SET_AT, GUEST_BYTES] = [8, 64] as const
interface Quick {
  readonly result: number
  /** False when the change has fewer steps. */
  readonly isInside: boolean
}
/** A thread changes its mask without the lock, and `happens` comes at the given step of that. */
function quickly(all: Scene, { kernel, slot }: Thread, step: number, happens: () => void): Quick {
  let left = step
  const files = new Files(all.page.memory, all.page.at, FIRST + 1)
  const fast = makeFast(kernel, files, {} as never, () => {
    if (--left === 0) happens()
  })
  const view = new DataView(new ArrayBuffer(GUEST_BYTES))
  // A program's masks begin with signal 1.
  view.setInt32(SET_AT, bits(USR1) >>> 1, true)
  const result = fast.quickMask(slot, all.slot, view, GUEST_BYTES, MaskChange.Block, SET_AT, 0)
  return { result, isInside: left <= 0 }
}
test("a mask doesn't change without the lock while it would hold back a signal that has come", () => {
  const all = caught()
  const { second } = all
  all.starter.kill(all.pid, USR1)
  const { result } = quickly(all, second, 0, () => {})
  expect(result).toBe(SLOW)
  expect(all.page.proc(second.slot, P.Blocked)).toBe(0)
  expect(second.kernel.claimSignal(second.slot)).toBe(USR1)
  expect(quickly(all, second, 0, () => {}).result).toBe(0)
  expect(all.page.proc(second.slot, P.Blocked)).toBe(bits(USR1))
})
test("a mask doesn't change without the lock while somebody who has it may have looked at the old mask", () => {
  const all = caught()
  const { second, starter } = all
  const { result } = quickly(all, second, 1, () => void starter.mutex.take())
  expect(result).toBe(SLOW)
  expect(all.page.proc(second.slot, P.Blocked)).toBe(0)
  starter.mutex.drop()
})
test("a signal that comes in the middle of that change is not lost either", () => {
  let step = 1
  for (let isInside = true; isInside; step++) {
    const all = caught()
    // It lets the signal through until the change, and would be asked first.
    const { taker, sleeper } = takerOf(all, () => void all.starter.kill(all.pid, USR1))
    taker.kernel.claimSignal(taker.slot)
    const before = wakesOf(all, sleeper)
    const quick = quickly(all, taker, step, () => void all.starter.kill(all.pid, USR1))
    isInside = quick.isInside
    if (!isInside) break
    // Either this thread runs the handler before it blocks the signal, or the other one was woken.
    const isHere = quick.result === SLOW && taker.kernel.deliverable(taker.slot)
    expect(isHere || wakesOf(all, sleeper) !== before).toBe(true)
  }
  expect(step).toBeGreaterThan(2)
})
