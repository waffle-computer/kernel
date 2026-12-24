/**
 * The leader of a session that alone has both ends of its terminal. When it ends, the last end that types goes, and that sends
 * SIGHUP to the leader: the process that is just ending. As on Linux, it ends once and with its own status.
 */
import { expect, test } from "bun:test"
import {
  Access,
  Disposition,
  F,
  FD_CLOEXEC,
  FILE_ACCESS,
  Ioctl,
  P,
  ProcState,
  Signal,
  THREAD_OVER,
  Terminals,
  exited,
} from "../core.ts"
import {
  LAST,
  ORDERS,
  type Prepare,
  type Scene,
  WORKERS,
  Who,
  bits,
  dispose,
  ended,
  endedAt,
  exec,
  leave,
  mask,
  outcome,
  runs,
  scene,
} from "./exec-scene.ts"

const { HUP, KILL } = Signal
const READ_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
const STATUS = exited(7)
const EVERYBODY = Object.values(Who)

/** `fdFlags` are those of the end that types. */
function leader(fdFlags = 0): Scene {
  const all = scene()
  const { page, starter, next, first, second, third, slot } = all
  for (const kernel of [page, starter, next, second.kernel, third.kernel]) new Terminals(kernel)
  const { kernel } = first
  const terminals = new Terminals(kernel)
  kernel.setsid(slot)
  const master = kernel.file(slot, terminals.openMaster(slot, READ_WRITE, fdFlags))
  const unlocked = new DataView(new ArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  expect(terminals.ioctl(slot, master, Ioctl.TIOCSPTLCK, 0, unlocked)).toBe(0)
  const terminal = kernel.fileWord(master, F.Target)
  kernel.update(() => terminals.open(slot, terminal, READ_WRITE, 0, true))
  expect(page.proc(slot, P.Terminal)).toBe(terminal + 1)
  return all
}
/** How the process ended. Nobody has the lock then. */
function endOf({ page, slot, parent }: Scene): number {
  expect(page.mutex.holder).toBe(0)
  expect(page.audit()).toEqual([])
  expect(page.proc(slot, P.State)).toBe(ProcState.Zombie)
  expect(page.proc(parent, P.ChildStatus)).toBe(page.proc(slot, P.Status))
  return page.proc(slot, P.Status)
}
const exit = ({ slot, kernel }: Scene[Who]): void => kernel.end(slot, STATUS)

test("one thread ends the process, and the threads leave in any order", () => {
  for (const [caller, ...others] of ORDERS) {
    const all = leader()
    exit(all[caller!])
    for (const who of others) leave(all[who])
    expect(endOf(all)).toBe(STATUS)
  }
})

/** The threads leave in `order`, of which the first one ends the process or has called exec, and the Worker of `gone` is ended at one step. */
async function endedLeaving(
  all: Scene,
  order: readonly Who[],
  gone: Who,
  step: number,
  ends = false,
) {
  let isInside = true
  for (const who of order) {
    const go = (): void => (ends && who === order[0] ? exit(all[who]) : leave(all[who]))
    if (who !== gone) {
      go()
      continue
    }
    isInside = endedAt(all.page, all[who].kernel, step, go)
    if (isInside) await all.page.recover(WORKERS[who])
  }
  return isInside
}
/** What comes of it when that Worker is ended at each of its steps, one after the other, and when it is through before. */
async function atAnyStep<T>(
  begin: () => Scene,
  look: (all: Scene) => T,
  order: readonly Who[],
  gone: Who,
  ends = false,
): Promise<T[]> {
  const seen = new Set<T>()
  let step = 1
  for (let isInside = true; isInside; step++) {
    const all = begin()
    isInside = await endedLeaving(all, order, gone, step, ends)
    seen.add(look(all))
  }
  expect(step).toBeGreaterThan(5)
  return Array.from(seen)
}
test("a Worker is ended at any step of that", async () => {
  for (const order of LAST)
    for (const gone of order) {
      const seen = await atAnyStep(leader, endOf, order, gone, true)
      // The Worker of the thread that ends the process may be gone before that is written down.
      expect(seen).toEqual(gone === order[0] ? [KILL, STATUS] : [STATUS])
    }
})
test("a Worker is told to stop, and is gone only when all others have left", async () => {
  for (const order of ORDERS)
    for (const stopped of order.slice(1)) {
      const all = leader()
      exit(all[order[0]!])
      all.page.condemn(WORKERS[stopped])
      for (const who of order.slice(1).filter((one) => one !== stopped)) leave(all[who])
      await all.page.recover(WORKERS[stopped])
      expect(endOf(all)).toBe(STATUS)
    }
})

/** What becomes of the next program, when the exec closes the end that types. The signal comes to it, as on Linux. */
const EXECS: Readonly<Record<string, { readonly prepare: Prepare; readonly expected: string }>> = {
  "SIGHUP ends it": { prepare: () => {}, expected: ended(HUP) },
  "SIGHUP waits, because the caller blocks it": {
    prepare: (_all, caller) => mask(caller, HUP),
    expected: runs(bits(HUP), bits(HUP)),
  },
  "it ignores SIGHUP": {
    prepare: (all) => dispose(all, HUP, Disposition.Ignore),
    expected: runs(),
  },
}
for (const [name, { prepare, expected }] of Object.entries(EXECS)) {
  /** `by` has called exec. */
  const begun = (by: Who): Scene => {
    const all = leader(FD_CLOEXEC)
    prepare(all, all[by], [])
    exec(all[by])
    return all
  }
  test(`one thread calls exec: ${name}`, () => {
    for (const by of EVERYBODY)
      for (const order of ORDERS) {
        const all = begun(by)
        for (const who of order) leave(all[who])
        expect(outcome(all)).toBe(expected)
      }
  })
  test(`a Worker is ended at any step of leaving for the next program: ${name}`, async () => {
    for (const order of LAST)
      for (const gone of order)
        expect(await atAnyStep(() => begun(Who.Second), outcome, order, gone)).toEqual([expected])
  })
}

test("a thread that has left can't leave again, and that doesn't keep the lock", () => {
  const all = scene()
  const { page, first, second } = all
  second.kernel.end(second.slot, THREAD_OVER)
  // Without an answer it would look for the thread for ever.
  const { nextThread } = second.kernel
  let looks = 0
  second.kernel.nextThread = (slot) => {
    if (++looks > page.at.processes) throw new Error("it looks for ever")
    return nextThread.call(second.kernel, slot)
  }
  expect(() => second.kernel.end(second.slot, THREAD_OVER)).toThrow("is not in the list")
  expect(page.mutex.holder).toBe(0)
  expect(page.audit()).toEqual([])
  page.kill(all.pid, KILL)
  for (const thread of [first, all.third]) leave(thread)
  expect(page.proc(all.slot, P.State)).toBe(ProcState.Zombie)
})
