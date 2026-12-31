/**
 * A signal for the process has come, and a thread that let it through stops doing so. Then its handler has run before, or
 * another thread that lets it through is woken for it.
 */
import { HostSignals } from "../host-signals.ts"
import { endProcess } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { SLOW } from "../../../kernel/abi/gate.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { processRow } from "../audit/processes.ts"
import { watch } from "../core/version.ts"
import { Kernel } from "../core.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { P, THREAD_OVER, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { comparisonKernel } from "../host-reply.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { newWorker } from "../world.ts"
import { Core } from "../core/builds.ts"
import { chooseForFile, testSteps } from "../scene.ts"
import {
  type Changed,
  type Scene,
  type Thread,
  CONT,
  SECOND,
  STOP,
  USR1,
  USR2,
  bits,
  changeMask,
  deliverable,
  dispose,
  endByItself,
  mask,
  retire,
  scene,
  send,
} from "./exec-scene.ts"

const chosen = await chooseForFile(afterAll)
const isInRust = chosen !== Core.TYPESCRIPT

/** The second and the third thread let a caught signal through, and the first one doesn't. */
function caught(): Scene {
  const all = scene()
  dispose(all, USR1, SignalMode.HANDLE)
  mask(all.first, USR1)
  return all
}
const wakesOf = ({ page }: Scene, { slot }: Thread): number => page.proc(slot, P.Wake)
/** Who got the signal just now. The kernel wakes only that one. */
function takerOf(all: Scene, sends: () => void): { taker: Thread; sleeper: Thread } {
  const { second, third } = all
  const before = wakesOf(all, second)
  const other = wakesOf(all, third)
  sends()
  const isSecond = wakesOf(all, second) !== before
  expect(wakesOf(all, third) !== other).toBe(!isSecond)
  return isSecond ? { taker: second, sleeper: third } : { taker: third, sleeper: second }
}

const HOLDS: Readonly<Record<string, (thread: Thread, all: Scene) => void>> = {
  "blocks it": ({ kernel, slot }) =>
    new HostSignals(kernel).changeMask(slot, MaskChange.Block, bits(USR1)),
  "waits with another mask": ({ kernel, slot }) =>
    void new HostSignals(kernel).suspend(slot, bits(USR1)),
  // The thread is still there after that call. Its end wakes somebody too, so that would hide what the call forgets.
  "makes its last call": (thread, all) => expect(retire(all, thread)).toBe(0),
  "puts its signals off and is gone": endByItself,
  "is gone": ({ kernel, slot }) => endProcess(kernel, slot, THREAD_OVER),
}
for (const [name, hold] of Object.entries(HOLDS))
  test(`the thread that was to take a signal ${name}, and another one is woken for it`, () => {
    const all = caught()
    const { taker, sleeper } = takerOf(all, () => void send(all, USR1))
    const before = wakesOf(all, sleeper)
    hold(taker, all)
    expect(wakesOf(all, sleeper)).not.toBe(before)
    expect(deliverable(sleeper)).toBe(true)
    expect(new HostSignals(sleeper.kernel).claimSignal(sleeper.slot)).toBe(USR1)
  })
test("another thread is woken for a signal that comes as a wait ends, whose old mask holds it back", () => {
  const all = caught()
  const sends = (): void => void send(all, USR1)
  const { taker, sleeper } = takerOf(all, sends)
  expect(new HostSignals(taker.kernel).claimSignal(taker.slot)).toBe(USR1)
  mask(taker, USR1)
  new HostSignals(taker.kernel).suspend(taker.slot, 0)
  const before = wakesOf(all, sleeper)
  sends()
  expect(wakesOf(all, sleeper)).toBe(before)
  new HostSignals(taker.kernel).endSuspend(taker.slot)
  expect(deliverable(taker)).toBe(false)
  expect(wakesOf(all, sleeper)).not.toBe(before)
  expect(new HostSignals(sleeper.kernel).claimSignal(sleeper.slot)).toBe(USR1)
})
test("another thread is woken for the second of two signals that the handler of the first holds back", () => {
  const all = caught()
  dispose(all, USR2, SignalMode.HANDLE)
  mask(all.first, USR1, USR2)
  const { taker, sleeper } = takerOf(all, () => {
    send(all, USR1)
    send(all, USR2)
  })
  const before = wakesOf(all, sleeper)
  // As the C library runs a handler.
  const signals = new HostSignals(taker.kernel)
  signals.critical(taker.slot, true)
  const first = signals.claimSignal(taker.slot)
  signals.changeMask(taker.slot, MaskChange.Block, bits(USR1, USR2))
  signals.critical(taker.slot, false)
  expect(wakesOf(all, sleeper)).not.toBe(before)
  const taken = [first, new HostSignals(sleeper.kernel).claimSignal(sleeper.slot)]
  expect(new Set(taken)).toEqual(new Set([USR1, USR2]))
})
test("nobody is woken when a thread blocks a signal that has not come", () => {
  const all = caught()
  const { second, third } = all
  send(all, USR1)
  const before = wakesOf(all, third)
  new HostSignals(second.kernel).changeMask(second.slot, MaskChange.Block, bits(USR2))
  expect(second.kernel.proc(second.slot, P.Blocked)).toBe(bits(USR2))
  expect(deliverable(second)).toBe(true)
  expect(wakesOf(all, third)).toBe(before)
})

/** The bridge uses the same Rust predicate for a wait as the Worker uses on return. */
function holdsBack({ kernel, slot }: Thread, mask = -1): boolean {
  if (kernel.core) return kernel.core.holdsBack(slot, mask)
  return comparisonKernel(kernel).wouldHoldBack(slot, mask)
}
test("a wait holds signals back when its mask lets none of those through that are due", () => {
  const all = caught()
  const { slot, kernel } = all.second
  dispose(all, USR2, SignalMode.HANDLE)
  expect(holdsBack(all.second, -1)).toBe(false)
  send(all, USR1)
  expect(holdsBack(all.second, bits(USR1))).toBe(true)
  expect(holdsBack(all.second, 0)).toBe(false)
  send(all, USR2)
  expect(holdsBack(all.second, bits(USR1))).toBe(false)
  expect(holdsBack(all.second, bits(USR1, USR2))).toBe(true)
  new HostSignals(kernel).critical(slot, true)
  expect(holdsBack(all.second, -1)).toBe(false)
})
test("nothing is held back while the process is stopped, whatever the mask is", () => {
  const all = caught()
  expect(holdsBack(all.second)).toBe(false)
  send(all, USR1)
  send(all, STOP)
  expect(all.second.kernel.isStopped(all.second.slot)).toBe(true)
  expect(deliverable(all.second)).toBe(false)
  expect(holdsBack(all.second)).toBe(true)
  expect(holdsBack(all.second, 0)).toBe(true)
  send(all, CONT)
  expect(all.second.kernel.isStopped(all.second.slot)).toBe(false)
  expect(deliverable(all.second)).toBe(true)
  expect(holdsBack(all.second, 0)).toBe(false)
})
/** Resume between the thread's pending read and the process's shared read, even on builds that pause on plain loads too. */
function resumeDuringLook(all: Scene): void {
  const { page, second, slot } = all
  const pending = (processRow(second.slot) + P.Pending) * WORD_BYTES
  const shared = (processRow(slot) + P.Shared) * WORD_BYTES
  let sawPending = false
  let resumed = false
  const { stores } = watch
  watch.stores = (...given) => {
    const next = stores?.(...given)
    return (site, address) => {
      next?.(site, address)
      if (address === pending) sawPending = true
      if (address !== shared || resumed) return
      expect(sawPending).toBe(true)
      resumed = true
      send(all, CONT)
    }
  }
  try {
    const { kernel } = newWorker(page.memory, page.at, SECOND, [])
    expect(holdsBack({ kernel, slot: second.slot })).toBe(true)
    expect(resumed).toBe(true)
  } finally {
    watch.stores = stores
  }
}
test("a pending signal is seen across a stop and resume", () => {
  const all = caught()
  const { page, second } = all
  class GoesOn extends Kernel {
    override isStopped(slot: number): boolean {
      send(all, CONT)
      return super.isStopped(slot)
    }
  }
  send(all, USR1)
  send(all, STOP)
  expect(all.second.kernel.isStopped(all.second.slot)).toBe(true)
  if (!isInRust) {
    const kernel = new GoesOn(page.memory, page.at, SECOND)
    expect(kernel.wouldHoldBack(second.slot)).toBe(true)
    // With a due signal that the mask lets through it must also look at the stop.
    expect(kernel.wouldHoldBack(second.slot, 0)).toBe(false)
  } else if (chosen === Core.RUST) {
    expect(holdsBack(second)).toBe(true)
    send(all, CONT)
    expect(holdsBack(second)).toBe(true)
  } else resumeDuringLook(all)
  expect(second.kernel.isStopped(second.slot)).toBe(false)
  expect(new HostSignals(second.kernel).claimSignal(second.slot)).toBe(USR1)
})

/** A thread blocks a signal without the lock, and `happens` comes at the given step of that. */
const quickly = (
  all: Scene,
  thread: Thread,
  step: number,
  happens: () => void,
  waits?: () => void,
): Changed =>
  changeMask(all, thread, MaskChange.Block, bits(USR1), {
    step,
    happens,
    ...(waits && { waits }),
  })
/** The quick way of the core in TypeScript only says that there is more to do. */
test.skipIf(isInRust)(
  "a mask doesn't change without the lock while it would hold back a signal that has come",
  () => {
    const all = caught()
    const { second } = all
    send(all, USR1)
    const { result } = quickly(all, second, 0, () => {})
    expect(result).toBe(SLOW)
    expect(all.page.proc(second.slot, P.Blocked)).toBe(0)
    expect(new HostSignals(second.kernel).claimSignal(second.slot)).toBe(USR1)
    expect(quickly(all, second, 0, () => {}).result).toBe(0)
    expect(all.page.proc(second.slot, P.Blocked)).toBe(bits(USR1))
  },
)
/** Rust makes the whole change in one call. Here the program leaves the signal where it is when it is asked to handle it. */
test.skipIf(!isInRust)(
  "another thread is woken for a signal that has come when a program blocks it",
  () => {
    const all = caught()
    const { taker, sleeper } = takerOf(all, () => void send(all, USR1))
    const before = wakesOf(all, sleeper)
    expect(quickly(all, taker, 0, () => {}).result).toBe(0)
    expect(all.page.proc(taker.slot, P.Blocked)).toBe(bits(USR1))
    expect(deliverable(taker)).toBe(false)
    expect(wakesOf(all, sleeper)).not.toBe(before)
    expect(new HostSignals(sleeper.kernel).claimSignal(sleeper.slot)).toBe(USR1)
  },
)
testSteps(
  "a mask doesn't change without the lock while somebody who has it may have looked at the old mask",
  () => {
    const all = caught()
    const { second, starter } = all
    const blocked = (): number => all.page.proc(second.slot, P.Blocked)
    const lock = new LockKeeper(starter, starter.worker)
    const seen: number[] = []
    const giveBack = (): void => {
      seen.push(blocked())
      lock.drop()
    }
    try {
      const { result } = quickly(all, second, 1, () => lock.take(), giveBack)
      // Rust waits for the lock. TypeScript asks the caller to retry.
      if (!isInRust) giveBack()
      expect(seen).toEqual([0])
      expect(result).toBe(isInRust ? 0 : SLOW)
      expect(blocked()).toBe(isInRust ? bits(USR1) : 0)
    } finally {
      if (holderOf(starter) === starter.worker + 1) lock.drop()
    }
  },
)
testSteps("a signal that comes in the middle of that change is not lost either", () => {
  let step = 1
  for (let isInside = true; isInside; step++) {
    const all = caught()
    // It lets the signal through until the change, and would be asked first.
    const { taker, sleeper } = takerOf(all, () => void send(all, USR1))
    expect(new HostSignals(taker.kernel).claimSignal(taker.slot)).toBe(USR1)
    const before = wakesOf(all, sleeper)
    const quick = quickly(all, taker, step, () => void send(all, USR1))
    isInside = quick.isInside
    if (!isInside) break
    // Either this thread runs the handler before it blocks the signal, or the other one was woken.
    const isHere = quick.result === SLOW && deliverable(taker)
    expect(isHere || wakesOf(all, sleeper) !== before).toBe(true)
  }
  expect(step).toBeGreaterThan(2)
})
