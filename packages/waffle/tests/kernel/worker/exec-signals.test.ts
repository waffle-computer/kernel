/**
 * A signal comes before a thread runs another program, or while the threads of its process leave the old one, or after that. What
 * must come out is what Linux does.
 */
import { afterAll, expect, test } from "bun:test"
import { GONE, SignalInfo } from "../../../kernel/abi/calls.ts"
import { SignalMode } from "../../../kernel/abi/wire.ts"
import { SystemImage } from "../../../kernel/late/system-image.ts"
import {
  CombinedCalls,
  Disposition,
  Files,
  MaskChange,
  P,
  Signal,
  THREAD_OVER,
  Task,
  takeSignal,
} from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { idle } from "../world.ts"
import {
  FIRST,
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
  dispose,
  ended,
  exec,
  leave,
  mask,
  maskAll,
  outcome,
  play,
  runs,
  scene,
} from "./exec-scene.ts"

await chooseForFile(afterAll)

const { INT, KILL, CHLD, CONT, STOP } = Signal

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

test("a signal waits for the next program, and a thread that leaves lets it in: it still waits", () => {
  const all = scene()
  const { second, third, page, pid } = all
  mask(second, TERM)
  exec(second)
  expect(page.kill(pid, TERM)).toBe(0)
  mask(third)
  for (const thread of [second, third, all.first]) leave(thread)
  expect(outcome(all)).toBe(runs(bits(TERM), bits(TERM)))
})

/** The old program has a handler for SIGTERM. */
function caught(): Scene {
  const all = scene()
  dispose(all, TERM, Disposition.Handle)
  return all
}
/** What a thread does that has not learned yet that it has to leave. */
const LAST_CALLS: Readonly<Record<string, (thread: Thread) => void>> = {
  "runs the handlers that are due": ({ kernel, slot }) => {
    expect(kernel.deliverable(slot)).toBe(false)
    expect(kernel.claimSignal(slot)).toBe(0)
  },
  "asks with sigtimedwait": ({ kernel, slot }) =>
    void expect(takeSignal(kernel, slot, bits(TERM), true)).toBeLessThan(0),
}
for (const [name, call] of Object.entries(LAST_CALLS))
  test(`a thread that leaves ${name}, and gets no signal of the next program`, () => {
    for (const time of ["before the exec", "after it"]) {
      const all = caught()
      const { first, second, third, page, pid } = all
      mask(second, TERM)
      const send = (now: string): void => void (now === time && page.kill(pid, TERM))
      send("before the exec")
      exec(second)
      send("after it")
      call(first)
      for (const thread of [second, third, first]) leave(thread)
      expect(outcome(all)).toBe(runs(bits(TERM), bits(TERM)))
    }
  })
test("a thread has taken a signal and has to leave before the handler begins: the next program gets it", () => {
  for (const isHeld of [false, true]) {
    const all = caught()
    const { first, second, third, page, pid } = all
    if (isHeld) mask(second, TERM)
    expect(page.kill(pid, TERM)).toBe(0)
    expect(first.kernel.claimSignal(first.slot)).toBe(TERM)
    exec(second)
    for (const thread of [first, third, second]) leave(thread)
    expect(outcome(all)).toBe(isHeld ? runs(bits(TERM), bits(TERM)) : ended(TERM))
  }
})
test("a taken signal counts as handled when the C library begins the handler, and not before", () => {
  const { page, pid, slot, first, second } = caught()
  const { kernel } = first
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const calls = new CombinedCalls(kernel, new Files(page.memory, page.at, FIRST), image, idle)
  const task = new Task(slot, pid)
  const taken = (): number => kernel.proc(slot, P.Taken)
  const begins = (): number => {
    calls.signal(task, 0, SignalMode.CRITICAL_ENTER)
    expect(calls.claim(task, new SignalInfo())).toBe(TERM)
    expect(taken()).toBe(TERM)
    return calls.signal(task, 0, SignalMode.CRITICAL_EXIT)
  }
  page.kill(pid, TERM)
  expect(begins()).toBe(0)
  expect(taken()).toBe(0)
  page.kill(pid, TERM)
  const claim = calls.claim.bind(calls)
  calls.claim = (...args) => {
    const signal = claim(...args)
    exec(second)
    return signal
  }
  expect(begins()).toBe(GONE)
  expect(taken()).toBe(TERM)
})
test("a signal that a thread has taken goes back for a next program only", () => {
  const all = caught()
  const { first, slot, page, pid } = all
  mask(all.second, TERM)
  mask(all.third, TERM)
  expect(page.kill(pid, TERM)).toBe(0)
  expect(first.kernel.claimSignal(first.slot)).toBe(TERM)
  first.kernel.end(first.slot, THREAD_OVER)
  expect(page.waitingSignals(slot)).toBe(0)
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
