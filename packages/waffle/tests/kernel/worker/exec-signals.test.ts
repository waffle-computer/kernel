/**
 * A signal comes while a thread runs another program and the threads of its process leave the old one. One thread plays the page
 * and all Workers, so each case has exactly one order. What must come out is what Linux does.
 */
import { expect, test } from "bun:test"
import {
  Disposition,
  Job,
  Kernel,
  LEAVING,
  MaskChange,
  P,
  PAGE_OWNER,
  ProcState,
  SharedStore,
  Signal,
  THREAD_OVER,
  kernelLayout,
  newMemory,
  signaled,
  valueOf,
} from "../core.ts"

/** Numbers of Workers. The last one starts the next program. */
const [STARTER, FIRST, SECOND, THIRD, NEXT] = [1, 2, 3, 4, 5] as const
/** The number of the program that the process runs, and also of the one that it goes on with. */
const PROGRAM = 3
const SOME_PAGES = 10
const { INT, KILL, CHLD, CONT, STOP } = Signal
/** The kernel has no names for these. */
const [USR1, USR2, TERM] = [10, 12, 15] as const

const bits = (...signals: readonly number[]): number =>
  signals.reduce<number>((mask, signal) => mask | (1 << signal), 0)

interface Thread {
  readonly slot: number
  readonly kernel: Kernel
}

/** A process with three threads, each in a Worker of its own. */
function scene() {
  const at = kernelLayout({ pages: 64, processes: 16 })
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  page.mutex.mayPark = false
  const begin = (worker: number, kind: Job): Kernel => {
    const kernel = new Kernel(memory, at, worker)
    kernel.begin()
    kernel.addModule(PROGRAM, kind)
    return kernel
  }
  const starter = begin(STARTER, Job.Exec)
  starter.setIdle(false)
  const parent = starter.createHost(STARTER)
  const slot = starter.fork(parent)
  const home = begin(FIRST, Job.Exec)
  starter.giveJob(slot, FIRST, start(Job.Exec))
  const first: Thread = { slot: home.nextJob(), kernel: home }
  home.finishJob(slot)
  const shared = home.addMemory(slot, SOME_PAGES)
  const addThread = (worker: number): Thread => {
    const kernel = begin(worker, Job.Thread)
    kernel.learnMemory(shared)
    expect(home.spawnThread(slot, PROGRAM, 0)).toBeGreaterThan(0)
    const thread = { slot: kernel.nextJob(), kernel }
    kernel.finishJob(thread.slot)
    return thread
  }
  const second = addThread(SECOND)
  const third = addThread(THIRD)
  const next = begin(NEXT, Job.Exec)
  const pid = page.proc(slot, P.Pid)
  return { page, starter, parent, next, slot, pid, first, second, third }
}
type Scene = ReturnType<typeof scene>

function start(kind: Job) {
  return { kind, module: PROGRAM, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
}
const exec = ({ slot, kernel }: Thread): void => kernel.replace(slot, start(Job.Exec))
/** What its Worker does once it sees that the thread has to go. */
function leave({ slot, kernel }: Thread): void {
  const why = kernel.proc(slot, P.Kill)
  expect(why).not.toBe(0)
  kernel.end(slot, why === LEAVING ? kernel.exitOf(slot) : signaled(why))
}

const signalsIn = (mask: number): string =>
  Array.from({ length: 32 }, (_, signal) => signal)
    .filter((signal) => mask & (1 << signal))
    .join(" ") || "none"
const ended = (signal: number): string => `ended by ${signal}`
const runs = (waiting = 0, blocked = 0, how = "runs"): string =>
  `the next program ${how}, waiting: ${signalsIn(waiting)}, blocked: ${signalsIn(blocked)}`

/** What became of the process, once a Worker has begun with its next program if there is one. */
function outcome({ page, next, slot, parent }: Scene): string {
  if (page.proc(slot, P.State) !== ProcState.Zombie) {
    expect(next.nextJob()).toBe(slot)
    next.finishJob(slot)
    const kill = page.proc(slot, P.Kill)
    if (kill !== 0) next.end(slot, signaled(kill))
  }
  expect(page.audit()).toEqual([])
  if (page.proc(slot, P.State) === ProcState.Zombie) {
    expect(page.proc(parent, P.ChildStatus)).toBe(page.proc(slot, P.Status))
    return ended(page.proc(slot, P.Status))
  }
  const stopped = page.proc(slot, P.Stopped)
  if (stopped) expect(valueOf(page.proc(parent, P.ChildStatus))).toBe(stopped)
  const waiting = page.waitingSignals(slot)
  return runs(waiting, page.proc(slot, P.Blocked), stopped ? `is stopped by ${stopped}` : "runs")
}

const Who = { First: "first", Second: "second", Third: "third" } as const
type Who = (typeof Who)[keyof typeof Who]
const EVERYBODY = Object.values(Who)
/** All orders in which the threads can leave. */
const ORDERS: readonly (readonly Who[])[] = EVERYBODY.flatMap((one) =>
  EVERYBODY.filter((two) => two !== one).map((two) => [
    one,
    two,
    EVERYBODY.find((three) => three !== one && three !== two)!,
  ]),
)
/** When something happens: before the exec, right after it, or when one, two or all threads have left. */
const TIMES = [-1, 0, 1, 2, 3] as const
type Time = (typeof TIMES)[number]
const timeName = (time: Time): string =>
  time === -1 ? "before the exec" : `after the exec, when ${time} of them have left`

/** The thread `by` calls exec, all threads leave in `order`, and `happens` comes at one point of it. */
interface Course {
  readonly by: Who
  readonly order: readonly Who[]
  readonly time: Time
  readonly happens: (scene: Scene) => void
}
function follow(all: Scene, { by, order, time, happens }: Course): string {
  if (time === -1) happens(all)
  exec(all[by])
  for (const [left, who] of order.entries()) {
    if (time === left) happens(all)
    leave(all[who])
  }
  if (time === order.length) happens(all)
  return outcome(all)
}
/** What is so before anything happens. `caller` is the thread that calls exec. */
type Prepare = (scene: Scene, caller: Thread, others: readonly Thread[]) => void
/** Plays it for each order and each time. Answers those with another outcome. */
function play(
  expected: (time: Time) => string,
  happens: (scene: Scene) => void,
  prepare: Prepare = () => {},
  times: readonly Time[] = TIMES,
  by: Who = Who.Second,
): string[] {
  const courses = ORDERS.flatMap((order) => times.map((time) => ({ by, order, time, happens })))
  return courses.flatMap((course) => {
    const all = scene()
    const others = EVERYBODY.filter((who) => who !== by).map((who) => all[who])
    prepare(all, all[by], others)
    const seen = follow(all, course)
    const { order, time } = course
    return seen === expected(time) ? [] : [`${timeName(time)} (${order.join(", ")}): ${seen}`]
  })
}
const always = (result: string) => () => result
const maskAll = (threads: readonly Thread[], ...signals: readonly number[]): void => {
  for (const thread of threads) mask(thread, ...signals)
}
const mask = ({ slot, kernel }: Thread, ...signals: readonly number[]): void =>
  kernel.changeMask(slot, MaskChange.Set, bits(...signals))
const dispose = ({ slot, first }: Scene, signal: number, how: Disposition): void =>
  void first.kernel.dispose(slot, signal, how, false)

interface SignalCase {
  readonly name: string
  readonly signals: readonly number[]
  readonly expected: string | ((time: Time) => string)
  readonly prepare?: Prepare
}
const SIGNALS: readonly SignalCase[] = [
  { name: "one that ends a process", signals: [TERM], expected: ended(TERM) },
  { name: "SIGKILL", signals: [KILL], expected: ended(KILL) },
  {
    name: "one that the old program catches",
    signals: [TERM],
    // The new program has no handler for it.
    expected: ended(TERM),
    prepare: (all) => dispose(all, TERM, Disposition.Handle),
  },
  {
    name: "one that all threads block",
    signals: [TERM],
    expected: runs(bits(TERM), bits(TERM)),
    prepare: (_, caller, others) => maskAll(others.concat(caller), TERM),
  },
  {
    name: "one that the old program catches and all threads block",
    signals: [TERM],
    expected: runs(bits(TERM), bits(TERM)),
    prepare: (all, caller, others) => {
      dispose(all, TERM, Disposition.Handle)
      maskAll(others.concat(caller), TERM)
    },
  },
  {
    name: "one that only the caller blocks",
    signals: [TERM],
    // Until the exec another thread takes it. Afterwards there is no other.
    expected: (time) => (time === -1 ? ended(TERM) : runs(bits(TERM), bits(TERM))),
    prepare: (_, caller) => mask(caller, TERM),
  },
  {
    name: "one that only the caller doesn't block",
    signals: [TERM],
    expected: ended(TERM),
    prepare: (_, _caller, others) => maskAll(others, TERM),
  },
  {
    name: "SIGKILL, and all threads block all signals",
    signals: [KILL],
    expected: ended(KILL),
    prepare: (_, caller, others) => {
      for (const { kernel, slot } of others.concat(caller))
        kernel.changeMask(slot, MaskChange.Set, -1)
    },
  },
  {
    name: "one that is ignored",
    signals: [TERM],
    expected: runs(),
    prepare: (all) => dispose(all, TERM, Disposition.Ignore),
  },
  { name: "one that does nothing", signals: [CHLD], expected: runs() },
  {
    name: "one that does nothing, but the old program catches it",
    signals: [CHLD],
    expected: runs(),
    prepare: (all) => dispose(all, CHLD, Disposition.Handle),
  },
  { name: "SIGSTOP", signals: [STOP], expected: runs(0, 0, `is stopped by ${STOP}`) },
  { name: "SIGSTOP and SIGCONT", signals: [STOP, CONT], expected: runs() },
  { name: "SIGSTOP and SIGKILL", signals: [STOP, KILL], expected: ended(KILL) },
  {
    name: "two, of which one is blocked",
    signals: [INT, TERM],
    expected: ended(TERM),
    prepare: (_, caller, others) => maskAll(others.concat(caller), INT),
  },
]
const senders = {
  "another process": ({ starter, pid }: Scene, signal: number) => starter.kill(pid, signal),
  "the page": ({ page, pid }: Scene, signal: number) => page.kill(pid, signal),
}

for (const [sender, send] of Object.entries(senders))
  for (const { name, signals, expected, prepare } of SIGNALS)
    test(`during an exec with threads, ${sender} sends ${name}`, () => {
      const happens = (all: Scene): void => {
        for (const signal of signals) expect(send(all, signal)).toBe(0)
      }
      const result = typeof expected === "string" ? always(expected) : expected
      expect(play(result, happens, prepare, TIMES, Who.Second)).toEqual([])
      expect(play(result, happens, prepare, TIMES, Who.First)).toEqual([])
    })

test("a signal for one thread: what waits for the caller goes on with it, what waits for another is gone", () => {
  const all: Prepare = (_, caller, others) => maskAll(others.concat(caller), USR1)
  const tell =
    (who: Who) =>
    (scene: Scene): void => {
      const { slot, kernel } = scene.third
      const thread = kernel.proc(scene[who].slot, P.Thread)
      expect(kernel.tell(slot, thread, USR1)).toBe(0)
    }
  const before = [-1] as const
  expect(play(always(runs(bits(USR1), bits(USR1))), tell(Who.Second), all, before)).toEqual([])
  expect(play(always(runs(0, bits(USR1))), tell(Who.First), all, before)).toEqual([])
  expect(play(always(runs(0, bits(USR1))), tell(Who.Third), all, before)).toEqual([])
})

test("a signal that waited for a handler of the caller ends the next program", () => {
  const catches: Prepare = (all) => dispose(all, USR1, Disposition.Handle)
  const tell = ({ second: { kernel, slot } }: Scene): void =>
    void kernel.tell(slot, kernel.proc(slot, P.Thread), USR1)
  expect(play(always(ended(USR1)), tell, catches, [-1])).toEqual([])
})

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
  const all = scene()
  mask(all.first, INT)
  mask(all.second, USR2)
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

test("the first thread has ended by itself before another one calls exec", () => {
  for (const time of TIMES.slice(0, 4)) {
    const all = scene()
    const { first, second, third, page, pid } = all
    first.kernel.hideThread(first.slot)
    first.kernel.end(first.slot, THREAD_OVER)
    mask(second, USR1)
    const send = (): void => void page.kill(pid, KILL)
    if (time === -1) send()
    exec(second)
    if (time === 0) send()
    leave(second)
    if (time === 1) send()
    leave(third)
    if (time === 2) send()
    expect(outcome(all)).toBe(ended(KILL))
  }
  const all = scene()
  all.first.kernel.hideThread(all.first.slot)
  all.first.kernel.end(all.first.slot, THREAD_OVER)
  mask(all.second, USR1)
  exec(all.second)
  leave(all.third)
  leave(all.second)
  expect(outcome(all)).toBe(runs(0, bits(USR1)))
  expect(all.page.proc(all.slot, P.Thread)).toBe(1)
})

test("the Worker of the first thread is ended during an exec, and a signal comes before, meanwhile or after that", async () => {
  const seen: string[] = []
  for (const time of ["before", "meanwhile", "after", "never"] as const) {
    const all = scene()
    const { second, third, page, pid } = all
    const send = (at: typeof time): void => void (at === time && page.kill(pid, TERM))
    exec(second)
    leave(second)
    leave(third)
    send("before")
    page.condemn(FIRST)
    send("meanwhile")
    await page.recover(FIRST)
    send("after")
    seen.push(outcome(all))
  }
  expect(seen).toEqual([ended(TERM), ended(TERM), ended(TERM), runs()])
})
