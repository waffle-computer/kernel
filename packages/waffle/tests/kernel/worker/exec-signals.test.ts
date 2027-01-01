/**
 * A signal comes before a thread runs another program, or while the threads of its process leave the old one, or after that. What
 * must come out is what Linux does.
 */
import { HostSignals } from "../host-signals.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { condemn } from "./children.ts"
import { endProcess } from "../processes.ts"
import { afterAll, expect, test } from "bun:test"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { Ended, Program } from "../compare/program.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { P, Signal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { chooseForFile } from "../scene.ts"
import { newWorker } from "../world.ts"
import {
  FIRST,
  ORDERS,
  TERM,
  TIMES,
  USR1,
  type Prepare,
  type Scene,
  type Thread,
  type Time,
  Who,
  always,
  bits,
  placeOf,
  deliverable,
  dispose,
  endByItself,
  ended,
  exec,
  leave,
  mask,
  maskAll,
  outcome,
  pending,
  play,
  runs,
  scene,
  send,
  sendFromPage,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

const { INT, KILL, CHLD, CONT, STOP } = Signal
/** A place in the program's memory for what it learns of a signal. */
const INFO = 1024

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
    prepare: (all) => dispose(all, TERM, SignalMode.HANDLE),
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
      dispose(all, TERM, SignalMode.HANDLE)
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
        new HostSignals(kernel).changeMask(slot, MaskChange.Set, -1)
    },
  },
  {
    name: "one that is ignored",
    signals: [TERM],
    expected: runs(),
    prepare: (all) => dispose(all, TERM, SignalMode.IGNORE),
  },
  { name: "one that does nothing", signals: [CHLD], expected: runs() },
  {
    name: "one that does nothing, but the old program catches it",
    signals: [CHLD],
    expected: runs(),
    prepare: (all) => dispose(all, CHLD, SignalMode.HANDLE),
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
  "another process": send,
  "the page": sendFromPage,
}

for (const [sender, sends] of Object.entries(senders))
  for (const { name, signals, expected, prepare } of SIGNALS)
    test(`during an exec with threads, ${sender} sends ${name}`, () => {
      const happens = (all: Scene): void => {
        for (const signal of signals) sends(all, signal)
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
      expect(new HostSignals(kernel).tell(slot, thread, USR1)).toBe(0)
    }
  const before = [-1] as const
  expect(play(always(runs(bits(USR1), bits(USR1))), tell(Who.Second), all, before)).toEqual([])
  expect(play(always(runs(0, bits(USR1))), tell(Who.First), all, before)).toEqual([])
  expect(play(always(runs(0, bits(USR1))), tell(Who.Third), all, before)).toEqual([])
})

/** What a thread sends with `raise` or `pthread_kill` that has to leave and hasn't learned it yet, and what comes of that. */
const LAST_SIGNALS: Readonly<
  Record<string, { signal: number; expected: string; prepare?: (all: Scene, to: Thread) => void }>
> = {
  "one that is blocked": {
    signal: USR1,
    expected: runs(),
    prepare: (_, to) => mask(to, USR1),
  },
  "one that the old program catches": {
    signal: USR1,
    expected: runs(),
    prepare: (all) => dispose(all, USR1, SignalMode.HANDLE),
  },
  "one that stops": { signal: STOP, expected: runs() },
  "one that ends a process": { signal: USR1, expected: ended(USR1) },
}
/** Who sends it to whom while the threads leave, and which thread has called exec. */
const LAST_SENDERS = [
  { by: Who.Second, from: Who.First, to: Who.First },
  { by: Who.Second, from: Who.Third, to: Who.First },
  { by: Who.Second, from: Who.Third, to: Who.Third },
  { by: Who.First, from: Who.Third, to: Who.Third },
]
/** Each of these at every moment until the sender itself has left. */
const LAST_COURSES = LAST_SENDERS.flatMap((sender) =>
  ORDERS.flatMap((order) =>
    Array.from({ length: order.indexOf(sender.from) + 1 }, (_, time) => ({
      ...sender,
      order,
      time,
    })),
  ),
)
for (const [name, { signal, expected, prepare }] of Object.entries(LAST_SIGNALS))
  test(`a thread that leaves for the next program sends ${name} to a thread: the next program never gets it`, () => {
    for (const { by, from, to, order, time } of LAST_COURSES) {
      const all = scene()
      const number = all.page.proc(all[to].slot, P.Thread)
      prepare?.(all, all[to])
      exec(all[by])
      for (const who of order.slice(0, time)) leave(all[who])
      new HostSignals(all[from].kernel).tell(all[from].slot, number, signal)
      for (const who of order.slice(time)) leave(all[who])
      const course = `${by} calls exec, ${from} to ${to}, ${time} of ${order.join(" ")}`
      expect(`${course}: ${outcome(all)}`).toBe(`${course}: ${expected}`)
    }
  })

test("a signal waits for the process and once more for the thread that calls exec: the next program gets both", () => {
  /** How often a program that asks for it would get it. */
  const waiting = ({ page, slot: home }: Scene, slot: number): number =>
    [page.proc(slot, P.Pending), page.proc(home, P.Shared)].filter((set) => set & bits(USR1)).length
  for (const who of [Who.First, Who.Second])
    for (const order of ORDERS) {
      const all = scene()
      const caller = all[who]
      const { slot, kernel } = caller
      maskAll([all.first, all.second, all.third], USR1)
      expect(new HostSignals(kernel).tell(slot, kernel.proc(slot, P.Thread), USR1)).toBe(0)
      send(all, USR1)
      expect(waiting(all, slot)).toBe(2)
      exec(caller)
      for (const thread of order) leave(all[thread])
      expect(outcome(all)).toBe(runs(bits(USR1), bits(USR1)))
      expect(waiting(all, all.slot)).toBe(2)
    }
})

test("a signal that waited for a handler of the caller ends the next program", () => {
  const catches: Prepare = (all) => dispose(all, USR1, SignalMode.HANDLE)
  const tell = ({ second: { kernel, slot } }: Scene): void =>
    void expect(new HostSignals(kernel).tell(slot, kernel.proc(slot, P.Thread), USR1)).toBe(0)
  expect(play(always(ended(USR1)), tell, catches, [-1])).toEqual([])
})

test("a signal waits for the next program, and a thread that leaves lets it in: it still waits", () => {
  const all = scene()
  const { second, third } = all
  mask(second, TERM)
  exec(second)
  sendFromPage(all, TERM)
  mask(third)
  for (const thread of [second, third, all.first]) leave(thread)
  expect(outcome(all)).toBe(runs(bits(TERM), bits(TERM)))
})

/** The old program has a handler for SIGTERM. */
function caught(): Scene {
  const all = scene()
  dispose(all, TERM, SignalMode.HANDLE)
  return all
}
/** As a program has it, whose masks begin with signal 1. */
const setOf = (signal: number): Uint8Array =>
  new Uint8Array(BigUint64Array.of(1n << BigInt(signal - 1)).buffer)
/** A `timespec`. */
const NO_TIME = new Uint8Array(16)
/** What a thread does that has not learned yet that it has to leave. */
const LAST_CALLS: Readonly<Record<string, (all: Scene, thread: Thread) => void>> = {
  "runs the handlers that are due": (_, { kernel, slot }) => {
    expect(deliverable({ kernel, slot })).toBe(false)
    expect(new HostSignals(kernel).claimSignal(slot)).toBe(0)
  },
  "asks with sigtimedwait": (all, thread) => {
    const program = new Program(placeOf(all, thread), false)
    expect(program.call("sigtimedwait", setOf(TERM), undefined, null, NO_TIME)).toBe(Ended.LEFT)
  },
}
for (const [name, call] of Object.entries(LAST_CALLS))
  test(`a thread that leaves ${name}, and gets no signal of the next program`, () => {
    for (const time of ["before the exec", "after it"]) {
      const all = caught()
      const { first, second, third } = all
      mask(second, TERM)
      const sendAt = (now: string): void => void (now === time && sendFromPage(all, TERM))
      sendAt("before the exec")
      exec(second)
      sendAt("after it")
      call(all, first)
      for (const thread of [second, third, first]) leave(thread)
      expect(outcome(all)).toBe(runs(bits(TERM), bits(TERM)))
    }
  })
test("a thread has taken a signal and has to leave before the handler begins: the next program gets it", () => {
  for (const isHeld of [false, true]) {
    const all = caught()
    const { first, second, third } = all
    if (isHeld) mask(second, TERM)
    sendFromPage(all, TERM)
    expect(new HostSignals(first.kernel).claimSignal(first.slot)).toBe(TERM)
    exec(second)
    for (const thread of [first, third, second]) leave(thread)
    expect(outcome(all)).toBe(isHeld ? runs(bits(TERM), bits(TERM)) : ended(TERM))
  }
})
test("a taken signal counts as handled when the C library begins the handler, and not before", () => {
  const all = caught()
  const { page, pid, slot, second } = all
  const program = new Program(newWorker(page.memory, page.at, FIRST, [makeTask(slot, pid)]), false)
  const taken = (): number => page.proc(slot, P.Taken)
  /** What the C library does, and `then` comes before the handler. */
  const begins = (then = (): void => {}): unknown => {
    expect(program.call("signal", 0, SignalMode.CRITICAL_ENTER)).toBe(0)
    expect(program.call("claim_signal", INFO)).toBe(TERM)
    expect(taken()).toBe(TERM)
    then()
    return program.call("signal", 0, SignalMode.CRITICAL_EXIT)
  }
  sendFromPage(all, TERM)
  expect(begins()).toBe(0)
  expect(taken()).toBe(0)
  sendFromPage(all, TERM)
  expect(begins(() => exec(second))).toBe(Ended.LEFT)
  expect(taken()).toBe(TERM)
})
test("a signal that a thread has taken goes back for a next program only", () => {
  const all = caught()
  const { first, slot, page } = all
  mask(all.second, TERM)
  mask(all.third, TERM)
  sendFromPage(all, TERM)
  expect(new HostSignals(first.kernel).claimSignal(first.slot)).toBe(TERM)
  endProcess(first.kernel, first.slot, THREAD_OVER)
  expect(pending(page, slot)).toBe(0)
})

test("the first thread has ended by itself before another one calls exec", () => {
  for (const time of TIMES.slice(0, 4)) {
    const all = scene()
    const { first, second, third } = all
    endByItself(first)
    mask(second, USR1)
    const sendAt = (now: Time): void => void (now === time && sendFromPage(all, KILL))
    sendAt(-1)
    exec(second)
    sendAt(0)
    leave(second)
    sendAt(1)
    leave(third)
    sendAt(2)
    expect(outcome(all)).toBe(ended(KILL))
  }
  const all = scene()
  endByItself(all.first)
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
    const { second, third, page } = all
    const sendAt = (now: typeof time): void => void (now === time && sendFromPage(all, TERM))
    exec(second)
    leave(second)
    leave(third)
    sendAt("before")
    condemn(page, FIRST)
    sendAt("meanwhile")
    await page.recover(FIRST)
    sendAt("after")
    seen.push(outcome(all))
  }
  expect(seen).toEqual([ended(TERM), ended(TERM), ended(TERM), runs()])
})
