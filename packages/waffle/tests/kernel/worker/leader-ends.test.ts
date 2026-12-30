/**
 * The leader of a session that alone has both ends of its terminal. When it ends, the last end that types goes, and that sends
 * SIGHUP to the leader: the process that is just ending. As on Linux, it ends once and with its own status.
 */
import { ProgramStarts } from "../program-start.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { condemn } from "./children.ts"
import { endProcess } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import {
  Access,
  F,
  G,
  P,
  ProcState,
  Signal,
  THREAD_OVER,
  exited,
} from "../../../kernel/tables/layout.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { PTY_MAJOR } from "../../../kernel/tables/terminal.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../scene.ts"
import { AT_CWD } from "../world.ts"
import { auditKernel } from "../audit/kernel.ts"
import {
  LAST,
  ORDERS,
  PROGRAM,
  type Prepare,
  type Scene,
  type Thread,
  WORKERS,
  Who,
  bits,
  callAs,
  dispose,
  ended,
  endedAt,
  exec,
  leave,
  mask,
  outcome,
  placeOf,
  runs,
  scene,
  sendFromPage,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

const { HUP, KILL } = Signal
const STATUS = exited(7)
const EVERYBODY = Object.values(Who)

const TERMINAL = "/terminal"
const UNLOCKED = new Uint8Array(Int32Array.BYTES_PER_ELEMENT)
/** The process leads a session with a terminal. Answers the descriptor of the end that types, which `typist` has, with these flags. */
function giveTerminal(all: Scene, typist: Thread, flags = 0): number {
  const { page, first, slot, pid } = all
  expect(callAs(all, typist, "tty_openpt", flags)).toBe(0)
  const fd = page.fdHigh(typist.slot) - 1
  expect(fd).toBeGreaterThanOrEqual(0)
  expect(callAs(all, typist, "tty_ioctl", fd, Ioctl.TIOCSPTLCK, UNLOCKED)).toBe(0)
  const terminal = page.fileWord(page.file(typist.slot, fd), F.Target)
  expect(callAs(all, first, "setsid")).toBe(pid)
  const place = placeOf(all, first)
  place.root.device(TERMINAL, PTY_MAJOR + terminal)
  const [me] = place.tasks
  expect(
    place.by.open(me!, AT_CWD, TERMINAL, true, 0, Access.Read | Access.Write, 0, 0),
  ).toBeGreaterThanOrEqual(0)
  expect(page.proc(slot, P.Terminal)).toBe(terminal + 1)
  return fd
}
/** It has both ends. `flags` are those of the end that types. */
function leader(flags = 0): Scene {
  const all = scene()
  giveTerminal(all, all.first, flags)
  return all
}
/** How the process ended. Nobody has the lock then. */
function endOf({ page, slot, parent }: Scene): number {
  expect(page.mutex.holder).toBe(0)
  expect(auditKernel(page)).toEqual([])
  expect(page.proc(slot, P.State)).toBe(ProcState.Zombie)
  expect(page.proc(parent, P.ChildStatus)).toBe(page.proc(slot, P.Status))
  return page.proc(slot, P.Status)
}
/** The page cleans up after a Worker that has ended, which is counted once nothing of it is left. */
async function recover({ page }: Scene, worker: number): Promise<void> {
  const deaths = page.words[G.Deaths]!
  await page.recover(worker)
  expect(page.words[G.Deaths]).toBe(deaths + 1)
}
const exit = ({ slot, kernel }: Scene[Who]): void => endProcess(kernel, slot, STATUS)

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
    if (isInside) await recover(all, WORKERS[who])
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
testSteps(
  "a Worker is ended at any step of that",
  async () => {
    for (const order of LAST)
      for (const gone of order) {
        const seen = await atAnyStep(leader, endOf, order, gone, true)
        // The Worker of the thread that ends the process may be gone before that is written down.
        expect(seen).toEqual(gone === order[0] ? [KILL, STATUS] : [STATUS])
      }
  },
  ALL_STEPS_HANG_MS,
)
test("a Worker is told to stop, and is gone only when all others have left", async () => {
  for (const order of ORDERS)
    for (const stopped of order.slice(1)) {
      const all = leader()
      exit(all[order[0]!])
      condemn(all.page, WORKERS[stopped])
      for (const who of order.slice(1).filter((one) => one !== stopped)) leave(all[who])
      await recover(all, WORKERS[stopped])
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
    prepare: (all) => dispose(all, HUP, SignalMode.IGNORE),
    expected: runs(),
  },
}
for (const [name, { prepare, expected }] of Object.entries(EXECS)) {
  /** `by` has called exec. */
  const begun = (by: Who): Scene => {
    const all = leader(PtyFlag.CLOEXEC)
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
  testSteps(
    `a Worker is ended at any step of leaving for the next program: ${name}`,
    async () => {
      for (const order of LAST)
        for (const gone of order)
          expect(await atAnyStep(() => begun(Who.Second), outcome, order, gone)).toEqual([expected])
    },
    ALL_STEPS_HANG_MS,
  )
}

/** How a process has nobody left who could end it later, so that a signal does it at once. */
const LEFT_ALONE: Readonly<Record<string, (all: Scene) => void>> = {
  "threads that nobody has begun": ({ first, second, third }) => {
    for (const { slot, kernel } of [second, third]) endProcess(kernel, slot, THREAD_OVER)
    for (const { kernel } of [second, third]) new WorkerJobs(kernel).setIdle(false)
    expect(new ProgramStarts(first.kernel).spawnThread(first.slot, PROGRAM, 0)).toBeGreaterThan(0)
    endProcess(first.kernel, first.slot, THREAD_OVER)
  },
  "a next program that waits for a Worker which was told to stop": ({ page, second, third }) => {
    exec(second)
    condemn(page, WORKERS.first)
    for (const thread of [second, third]) leave(thread)
  },
}
for (const [what, leaveAlone] of Object.entries(LEFT_ALONE))
  test(`another process hangs up, and that ends the leader at once, which has ${what}`, async () => {
    const all = scene()
    const { page, starter, parent, slot } = all
    const fd = giveTerminal(all, { slot: parent, kernel: starter })
    leaveAlone(all)
    expect(page.proc(slot, P.State)).toBe(ProcState.Running)
    expect(auditKernel(page)).toEqual([])
    expect(callAs(all, { kernel: starter, slot: parent }, "fd_close", fd)).toBe(0)
    expect(endOf(all)).toBe(HUP)
    await recover(all, WORKERS.first)
    expect(endOf(all)).toBe(HUP)
  })

/** Without an answer the core in TypeScript would look for the thread for ever. Answers how often it has looked. */
function boundLooks({ kernel }: Thread): () => number {
  const { nextThread } = kernel
  let looks = 0
  kernel.nextThread = (slot) => {
    if (++looks > kernel.at.processes) throw new Error("it looks for ever")
    return nextThread.call(kernel, slot)
  }
  return () => looks
}
/** What JavaScriptCore says when a module stops itself, and where `ask` in `host-calls.ts` has called it. */
const TRAP = "Unreachable code should not be executed (evaluating 'call(...given)')"
/** What `work` throws. */
function thrownBy(work: () => void): unknown {
  try {
    work()
  } catch (error) {
    return error
  }
  throw new Error("it threw nothing")
}
test("a thread that has left can't leave again, and that doesn't keep the lock", () => {
  const all = scene()
  const { page, first, second } = all
  const again = (): void => endProcess(second.kernel, second.slot, THREAD_OVER)
  again()
  // It reads the list in Rust, which has no hook and no text of its own.
  const looks = second.kernel.core ? undefined : boundLooks(second)
  if (!looks) expect(page.proc(second.slot, P.State)).toBe(ProcState.Free)
  // Only once: another try would give back a lock that this one has kept.
  const error = thrownBy(again)
  expect(page.mutex.holder).toBe(0)
  expect(error).toBeInstanceOf(looks ? Error : WebAssembly.RuntimeError)
  expect((error as Error).message).toBe(
    looks ? `thread ${second.slot} is not in the list of process ${first.slot}` : TRAP,
  )
  if (looks) expect(looks()).toBeGreaterThan(0)
  else expect(page.words[G.Broken]).toBe(BrokenWord.NONE)
  expect(auditKernel(page)).toEqual([])
  sendFromPage(all, KILL)
  for (const thread of [first, all.third]) leave(thread)
  expect(page.proc(all.slot, P.State)).toBe(ProcState.Zombie)
})
