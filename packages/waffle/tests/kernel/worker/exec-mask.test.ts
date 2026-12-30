/** The next program begins with the signal mask of the thread that called exec, whatever the other threads and their Workers do meanwhile. */
import { HostSignals } from "../host-signals.ts"
import { condemn } from "./children.ts"
import { afterAll, expect, test } from "bun:test"
import { Condemned, MaskChange } from "../../../kernel/tables/process.ts"
import { P, Signal } from "../../../kernel/tables/layout.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../scene.ts"
import {
  FIRST,
  LAST,
  ORDERS,
  SECOND,
  TERM,
  type Thread,
  USR1,
  USR2,
  WORKERS,
  Who,
  bits,
  changeMask,
  ended,
  endedAt,
  exec,
  leave,
  mask,
  outcome,
  runs,
  scene,
  type Scene,
  send,
  sendFromPage,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

const { INT } = Signal
/** The first thread has another mask than the one that calls exec. */
function masked(): Scene {
  const all = scene()
  mask(all.first, INT)
  mask(all.second, USR2)
  return all
}

/** What the first thread may still do with its mask until it sees that it has to go. */
const CHANGES: Readonly<Record<string, (first: Thread) => void>> = {
  "blocks more": ({ kernel, slot }) => {
    new HostSignals(kernel).changeMask(slot, MaskChange.Block, bits(USR1))
    expect(kernel.proc(slot, P.Blocked)).toBe(bits(INT, USR1))
  },
  "blocks nothing": ({ kernel, slot }) => {
    new HostSignals(kernel).changeMask(slot, MaskChange.Set, 0)
    expect(kernel.proc(slot, P.Blocked)).toBe(0)
  },
  "waits with another mask": ({ kernel, slot }) => void new HostSignals(kernel).suspend(slot, 0),
  "waits with another mask, and has its own again": ({ kernel, slot }) => {
    const signals = new HostSignals(kernel)
    signals.suspend(slot, 0)
    signals.endSuspend(slot)
  },
  "puts its signals off, because it ends by itself": ({ kernel, slot }) =>
    void new HostSignals(kernel).critical(slot, true),
}
/** `change` comes before the exec, or as the last thing that the first thread does. */
function maskAfter(
  order: readonly Who[],
  change: (first: Thread) => void,
  isBefore: boolean,
): string {
  const all = masked()
  if (isBefore) change(all.first)
  exec(all.second)
  // It waits for the next program, whatever the first thread lets in.
  send(all, USR2)
  for (const who of order) {
    if (who === Who.First && !isBefore) change(all.first)
    leave(all[who])
  }
  return outcome(all)
}
for (const [name, change] of Object.entries(CHANGES))
  test(`the next program has the mask of the thread that called exec, also when the first thread ${name}`, () => {
    const seen = ORDERS.flatMap((order) => [
      maskAfter(order, change, true),
      maskAfter(order, change, false),
    ])
    expect(seen).toHaveLength(12)
    for (const result of seen) expect(result).toBe(runs(bits(USR2), bits(USR2)))
  })

/** The first thread changes its mask, and `happens` comes at the given step of that. False when there are fewer. */
const changeWithout = (all: Scene, how: MaskChange, step: number, happens: () => void): boolean =>
  changeMask(all, all.first, how, bits(INT), { step, happens, withLock: true }).isInside
/** One that was told to stop gets the lock no more, so a change that needs it is over there. */
function untilStopped(change: () => void): void {
  try {
    change()
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
  }
}
/** A process whose first thread is about to make that change. */
function before(how: MaskChange): Scene {
  const all = scene()
  if (how === MaskChange.Unblock) mask(all.first, INT)
  mask(all.second, USR2)
  return all
}
for (const how of [MaskChange.Block, MaskChange.Unblock]) {
  testSteps(
    `it has that mask also when the exec comes in the middle of a change without the lock: ${MaskChange[how]}`,
    () => {
      let step = 1
      for (let isInside = true; isInside; step++) {
        const all = before(how)
        isInside = changeWithout(all, how, step, () => exec(all.second))
        if (!isInside) exec(all.second)
        for (const thread of [all.second, all.third, all.first]) leave(thread)
        expect(outcome(all)).toBe(runs(0, bits(USR2)))
      }
      expect(step).toBeGreaterThan(2)
    },
  )
  testSteps(
    `and when the page also stops the Worker of the first thread in the middle of that change: ${MaskChange[how]}`,
    async () => {
      let step = 1
      for (let isInside = true; isInside; step++) {
        const all = before(how)
        const { page, second, third } = all
        const stop = (): void => {
          exec(second)
          leave(second)
          leave(third)
          condemn(page, FIRST)
        }
        isInside = false
        const stopInside = (): void => {
          isInside = true
          stop()
        }
        untilStopped(() => changeWithout(all, how, step, stopInside))
        if (!isInside) stop()
        await page.recover(FIRST)
        expect(outcome(all)).toBe(runs(0, bits(USR2)))
      }
      expect(step).toBeGreaterThan(2)
    },
  )
}

/** All threads leave in `order`, and the Worker of `gone` is ended at a step of that. */
async function endedLeaving(order: readonly Who[], gone: Who, step: number, signal: number) {
  const all = masked()
  exec(all.second)
  sendFromPage(all, signal)
  let isInside = true
  for (const who of order) {
    if (who !== gone) {
      leave(all[who])
      continue
    }
    isInside = endedAt(all.page, all[who].kernel, step, () => leave(all[who]))
    if (isInside) await all.page.recover(WORKERS[who])
  }
  return { isInside, seen: outcome(all) }
}
for (const { signal, expected } of [
  { signal: USR2, expected: runs(bits(USR2), bits(USR2)) },
  { signal: TERM, expected: ended(TERM) },
])
  testSteps(
    `a Worker is ended at any step of leaving the old program, and signal ${signal} came: ${expected}`,
    async () => {
      for (const order of LAST)
        for (const gone of order) {
          const seen = new Set<string>()
          let step = 1
          for (let isInside = true; isInside; step++) {
            const result = await endedLeaving(order, gone, step, signal)
            isInside = result.isInside
            seen.add(result.seen)
          }
          expect(Array.from(seen)).toEqual([expected])
          expect(step).toBeGreaterThan(5)
        }
    },
    ALL_STEPS_HANG_MS,
  )

testSteps(
  "the Worker of the caller is ended at any step of the exec: the process is killed, or the next program has the caller's mask",
  async () => {
    const seen = new Set<string>()
    let step = 1
    for (let isInside = true; isInside; step++) {
      const all = masked()
      isInside = endedAt(all.page, all.second.kernel, step, () => exec(all.second))
      if (isInside) await all.page.recover(SECOND)
      else leave(all.second)
      leave(all.third)
      leave(all.first)
      seen.add(outcome(all))
    }
    expect(Array.from(seen)).toEqual([ended(Signal.KILL), runs(0, bits(USR2))])
    expect(step).toBeGreaterThan(5)
  },
)
