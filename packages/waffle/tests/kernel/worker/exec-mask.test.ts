/** The next program begins with the signal mask of the thread that called exec, whatever the other threads and their Workers do meanwhile. */
import { expect, test } from "bun:test"
import { SLOW } from "../../../kernel/abi/gate.ts"
import { Files, type Kernel, MaskChange, Signal, makeFast } from "../core.ts"
import {
  FIRST,
  ORDERS,
  SECOND,
  TERM,
  THIRD,
  type Thread,
  USR1,
  USR2,
  Who,
  bits,
  ended,
  exec,
  leave,
  mask,
  outcome,
  runs,
  scene,
  type Scene,
} from "./exec-scene.ts"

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
  "blocks more": ({ kernel, slot }) => kernel.changeMask(slot, MaskChange.Block, bits(USR1)),
  "blocks nothing": ({ kernel, slot }) => kernel.changeMask(slot, MaskChange.Set, 0),
  "waits with another mask": ({ kernel, slot }) => void kernel.suspend(slot, 0),
  "waits with another mask, and has its own again": ({ kernel, slot }) => {
    kernel.suspend(slot, 0)
    kernel.endSuspend(slot)
  },
  "ends by itself": ({ kernel, slot }) => kernel.hideThread(slot),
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
  all.starter.kill(all.pid, USR2)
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
    expect(seen).toEqual(seen.map(() => runs(bits(USR2), bits(USR2))))
  })

/** Where the program of the first thread has a mask, and how much memory it has. */
const [SET_AT, GUEST_BYTES] = [8, 64] as const
/** The first thread changes its mask as programs do, and `happens` comes at the given step of that. False when there are fewer. */
function changeWithout(
  all: Scene,
  how: MaskChange,
  step: number,
  happens: () => void,
  isStopped = false,
): boolean {
  const { page, slot, first } = all
  let left = step
  const files = new Files(page.memory, page.at, FIRST + 1)
  const fast = makeFast(first.kernel, files, {} as never, () => {
    if (--left === 0) happens()
  })
  const view = new DataView(new ArrayBuffer(GUEST_BYTES))
  // A program's masks begin with signal 1.
  view.setInt32(SET_AT, bits(INT) >>> 1, true)
  const quick = fast.quickMask(slot, slot, view, GUEST_BYTES, how, SET_AT, 0)
  // One that was told to stop gets the lock no more.
  if (quick === SLOW && !isStopped) fast.mask(slot, view, GUEST_BYTES, how, SET_AT, 0)
  return left <= 0
}
/** A process whose first thread is about to make that change. */
function before(how: MaskChange): Scene {
  const all = scene()
  if (how === MaskChange.Unblock) mask(all.first, INT)
  mask(all.second, USR2)
  return all
}
for (const how of [MaskChange.Block, MaskChange.Unblock]) {
  test(`it has that mask also when the exec comes in the middle of a change without the lock: ${MaskChange[how]}`, () => {
    let step = 1
    for (let isInside = true; isInside; step++) {
      const all = before(how)
      isInside = changeWithout(all, how, step, () => exec(all.second))
      if (!isInside) exec(all.second)
      for (const thread of [all.second, all.third, all.first]) leave(thread)
      expect(outcome(all)).toBe(runs(0, bits(USR2)))
    }
    expect(step).toBeGreaterThan(2)
  })
  test(`and when the page also stops the Worker of the first thread in the middle of that change: ${MaskChange[how]}`, async () => {
    let step = 1
    for (let isInside = true; isInside; step++) {
      const all = before(how)
      const { page, second, third } = all
      const stop = (): void => {
        exec(second)
        leave(second)
        leave(third)
        page.condemn(FIRST)
      }
      isInside = changeWithout(all, how, step, stop, true)
      if (!isInside) stop()
      await page.recover(FIRST)
      expect(outcome(all)).toBe(runs(0, bits(USR2)))
    }
    expect(step).toBeGreaterThan(2)
  })
}

class Ended extends Error {}
/** A Worker is ended at one step of what it does. False when it was through before. */
function endedAt({ words }: Kernel, worker: Kernel, step: number, act: () => void): boolean {
  let left = step
  let then: Int32Array | undefined
  worker.chaos = () => {
    if (--left !== 0) return
    then = words.slice()
    throw new Ended()
  }
  try {
    act()
  } catch (error) {
    if (!(error instanceof Ended)) throw error
  }
  worker.chaos = undefined
  // It would tidy up after an error. One that is ended doesn't.
  if (then) words.set(then)
  return then !== undefined
}
const WORKERS = { [Who.First]: FIRST, [Who.Second]: SECOND, [Who.Third]: THIRD } as const
/** All threads leave in `order`, and the Worker of `gone` is ended at a step of that. */
async function endedLeaving(order: readonly Who[], gone: Who, step: number, signal: number) {
  const all = masked()
  exec(all.second)
  all.page.kill(all.pid, signal)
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
/** Each is the last one once. Whoever is last ends the process, or lets it go on with its next program. */
const LAST = [
  [Who.Second, Who.Third, Who.First],
  [Who.First, Who.Third, Who.Second],
  [Who.First, Who.Second, Who.Third],
] as const
for (const { signal, expected } of [
  { signal: USR2, expected: runs(bits(USR2), bits(USR2)) },
  { signal: TERM, expected: ended(TERM) },
])
  test(`a Worker is ended at any step of leaving the old program, and signal ${signal} came: ${expected}`, async () => {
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
  })

test("the Worker of the caller is ended at any step of the exec: the process is killed, or the next program has the caller's mask", async () => {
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
})
