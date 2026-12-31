/** What a Worker asks the kernel around a wait or a handler: other masks, parts that nothing may cut short, and the next signal. */
import { fromTables } from "../../../kernel/abi/process.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { alarmOf, type AlarmSetting } from "../../../kernel/tables/alarms.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { Job, P, Signal as KernelSignal, THREAD_OVER } from "../../../kernel/tables/layout.ts"
import { readAlarm, ringAlarm, setAlarm } from "../core.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import { as, CANCEL, type Cases, joined, childOf, isOwn, mask, thread } from "./case.ts"
import type { Answer, At, Program } from "./program.ts"

/** As the tables have them, a bit each. */
const bits = (...some: readonly number[]): number =>
  some.reduce((all, signal) => all | (1 << signal), 0)
const kill = (p: Program, signal: number): unknown => p.signalProcess(p.task.pid, signal)
const handled = (p: Program, ...some: readonly number[]): void => {
  for (const signal of some) isOwn(p, signal, SignalMode.HANDLE)
}
const change = (p: Program, how: MaskChange, ...some: readonly number[]): void =>
  p.world.signals.changeMask(p.task.slot, how, bits(...some))
/** Its answer is a wake word, which the versions need not have in common. */
function suspend(p: Program, ...some: readonly number[]): void {
  p.world.signals.suspend(p.task.slot, bits(...some))
}

const MASKS: Cases = {
  "hold a signal back with the lock": { call: (p) => change(p, MaskChange.Block, Signal.INT) },
  "hold back what nobody can": {
    call: (p) => change(p, MaskChange.Set, Signal.KILL, Signal.STOP, Signal.INT),
  },
  "hold back a signal that has come": {
    prepare: (p) => {
      handled(p, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => change(p, MaskChange.Block, Signal.INT),
  },
  "hold back a signal that another thread can take": {
    prepare: (p) => {
      handled(p, Signal.INT)
      thread(p)
      kill(p, Signal.INT)
    },
    call: (p) => change(p, MaskChange.Block, Signal.INT),
  },
  "let in a signal that is handled": {
    prepare: (p) => {
      handled(p, Signal.INT)
      mask(p, MaskChange.Block, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => change(p, MaskChange.Unblock, Signal.INT),
  },
  "let in a signal that ends the program": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => change(p, MaskChange.Unblock, Signal.INT),
  },
  "let in a signal that stops the program": {
    prepare: (p) => {
      mask(p, MaskChange.Block, KernelSignal.TSTP)
      kill(p, KernelSignal.TSTP)
    },
    call: (p) => change(p, MaskChange.Set),
  },
  "leave a signal of the process to another thread": {
    prepare: (p) => {
      handled(p, Signal.INT)
      thread(p)
      kill(p, Signal.INT)
    },
    call: (p) => change(p, MaskChange.Block, Signal.INT),
  },
}

const WAITS: Cases = {
  "wait with another mask": { call: (p) => suspend(p, Signal.INT, Signal.KILL) },
  "wait with the own mask": {
    prepare: (p) => mask(p, MaskChange.Block, Signal.INT),
    call: (p) => void p.world.signals.suspend(p.task.slot, undefined),
  },
  "wait with a mask that lets a signal in": {
    prepare: (p) => {
      handled(p, Signal.INT)
      mask(p, MaskChange.Block, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => suspend(p),
  },
  "wait with a mask that lets in what ends the program": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => suspend(p),
  },
  "wait with a mask, and ask again": {
    prepare: (p) => suspend(p, Signal.INT),
    call: (p) => suspend(p, Signal.TERM),
  },
  "take the own mask back": {
    prepare: (p) => {
      mask(p, MaskChange.Block, Signal.TERM)
      suspend(p, Signal.INT)
    },
    call: (p) => p.world.signals.endSuspend(p.task.slot),
  },
  "take the own mask back, and let a signal in": {
    prepare: (p) => {
      suspend(p, Signal.INT)
      kill(p, Signal.INT)
    },
    call: (p) => p.world.signals.endSuspend(p.task.slot),
  },
  "take the own mask back without a wait": { call: (p) => p.world.signals.endSuspend(p.task.slot) },
  "put a wait aside for a handler": {
    prepare: (p) => suspend(p, Signal.INT),
    call: (p) => p.world.signals.setSuspended(p.task.slot, false, 0),
  },
  "go on with a wait after a handler": {
    call: (p) => p.world.signals.setSuspended(p.task.slot, true, bits(Signal.TERM)),
  },
}

const PARTS: Cases = {
  "begin a part that no signal cuts short": {
    call: (p) => p.world.signals.critical(p.task.slot, true),
  },
  "end a part that no signal cuts short": {
    prepare: (p) => p.world.signals.critical(p.task.slot, true),
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
  "end a part that has not begun": { call: (p) => p.world.signals.critical(p.task.slot, false) },
  "end a part while the program has to end": {
    prepare: (p) => {
      p.world.signals.critical(p.task.slot, true)
      kill(p, Signal.TERM)
    },
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
  "end a part within another": {
    prepare: (p) => {
      for (let i = 0; i < 2; i++) p.world.signals.critical(p.task.slot, true)
      kill(p, Signal.TERM)
    },
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
}

/** What comes for a whole group while one of it is about to fork. */
const OWN_GROUP = 0
const HEARS_NOTHING = "the child hears nothing of a signal that came for its group just before"
const begins = (p: Program): unknown => p.world.signals.critical(p.task.slot, true)
const toGroup = (p: Program, signal: number): unknown => p.call("kill_group", OWN_GROUP, signal)
const forks = (p: Program): unknown => {
  const child = p.fork()
  return typeof child === "number" ? child : `row ${child.slot}`
}
const FORKS: Cases = {
  "fork in a part in which a signal came for the group": {
    unlikeTypeScript: HEARS_NOTHING,
    prepare: (p) => {
      handled(p, Signal.INT)
      begins(p)
      toGroup(p, Signal.INT)
    },
    call: forks,
  },
  "fork in a part in which a signal came for the process alone": {
    prepare: (p) => {
      handled(p, Signal.INT)
      begins(p)
      kill(p, Signal.INT)
    },
    call: forks,
  },
  "fork in a part in which a signal came that ends the group": {
    unlikeTypeScript: "it makes a child that nobody ends",
    prepare: (p) => {
      begins(p)
      toGroup(p, Signal.TERM)
    },
    call: forks,
  },
  "fork in a part in which the group was stopped": {
    unlikeTypeScript: HEARS_NOTHING,
    prepare: (p) => {
      begins(p)
      toGroup(p, Signal.STOP)
    },
    call: forks,
  },
  "begin a part once a signal has come for the group": {
    prepare: (p) => {
      handled(p, Signal.INT)
      toGroup(p, Signal.INT)
    },
    call: begins,
  },
  "a signal comes for the group in such a part": {
    prepare: (p) => {
      handled(p, Signal.INT)
      begins(p)
    },
    call: (p) => toGroup(p, Signal.INT),
  },
  "end a part in which a signal came for the group": {
    prepare: (p) => {
      handled(p, Signal.INT)
      begins(p)
      toGroup(p, Signal.INT)
    },
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
}

/** The next signals of the caller, until there is none. */
function claimed({ world: { signals }, task }: Program): string {
  const said: string[] = []
  for (let next = signals.takeClaim(task.slot); next; next = signals.takeClaim(task.slot))
    said.push(`${next.signal}${next.isFromThread ? " from a thread" : ""}`)
  return said.join() || "none"
}
const claim = (p: Program): unknown => p.world.signals.claimSignal(p.task.slot)
const NEXT = { path: "/bin/next", args: new Uint8Array(3), name: "next" }
const START = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
/** Another thread of the caller has started a program, and the caller has still to leave. */
function goesOn(p: Program): void {
  const slot = thread(p)
  p.world.programs.replace(slot, START, NEXT)
  p.end(slot, 0)
}
/** It has taken a signal that was sent to its process, and its handler has not begun. */
function taken(p: Program, signal: number = Signal.INT): void {
  const {
    world: { signals },
    task,
  } = p
  handled(p, fromTables(signal))
  signals.tell(task.slot, 1, signal)
  if (signals.claimSignal(task.slot) !== signal) throw new Error("it has taken nothing")
}
const CLAIMS: Cases = {
  "no signal to handle": { call: claimed },
  "a signal to handle": {
    prepare: (p) => {
      handled(p, Signal.INT)
      kill(p, Signal.INT)
    },
    call: claim,
  },
  "a signal to handle that is held back": {
    prepare: (p) => {
      handled(p, Signal.INT)
      mask(p, MaskChange.Block, Signal.INT)
      kill(p, Signal.INT)
    },
    call: claimed,
  },
  "a signal to handle that was sent to the thread": {
    prepare: (p) => {
      handled(p, Signal.TERM)
      thread(p)
      p.call("thread_kill", 1, Signal.TERM)
    },
    call: (p) => {
      const next = p.world.signals.takeClaim(p.task.slot)
      return `${next?.signal ?? 0} ${next?.isFromThread ?? false}`
    },
  },
  "several signals to handle": {
    isInPieces: true,
    prepare: (p) => {
      handled(p, KernelSignal.HUP, Signal.TERM, Signal.CHLD, CANCEL)
      thread(p)
      for (const signal of [Signal.TERM, CANCEL]) p.call("thread_kill", 1, signal)
      for (const signal of [Signal.CHLD, KernelSignal.HUP]) kill(p, signal)
    },
    call: claimed,
  },
  "a signal to handle that the next program gets": {
    prepare: (p) => {
      handled(p, Signal.INT)
      goesOn(p)
      kill(p, Signal.INT)
    },
    call: claimed,
  },
  "leave with a signal whose handler has not begun": {
    prepare: (p) => {
      taken(p)
      goesOn(p)
    },
    call: (p) => p.end(p.task.slot, 0),
  },
  "the same when the next program holds that signal back": {
    prepare: (p) => {
      taken(p)
      change(p, MaskChange.Block, Signal.INT)
      goesOn(p)
    },
    call: (p) => p.end(p.task.slot, 0),
  },
  "the same with the end of a thread that was to be handled": {
    prepare: (p) => {
      taken(p, KernelSignal.CANCEL)
      goesOn(p)
    },
    call: (p) => p.end(p.task.slot, 0),
  },
  "the same when no program comes": {
    prepare: (p) => {
      taken(p)
      thread(p)
    },
    call: (p) => p.end(p.task.slot, THREAD_OVER),
  },
  "a handler begins": {
    prepare: (p) => {
      p.world.signals.critical(p.task.slot, true)
      taken(p)
    },
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
  "a handler doesn't begin any more": {
    prepare: (p) => {
      p.world.signals.critical(p.task.slot, true)
      taken(p)
      goesOn(p)
    },
    call: (p) => p.world.signals.critical(p.task.slot, false),
  },
}

/** Where a thread waits. */
const WORD = 64
/** Another thread of the caller, which waits. */
function sleeper(p: Program): number {
  const slot = thread(p)
  as(p, makeTask(slot, p.task.pid, p.task.slot), () => p.waitAt(WORD))
  return slot
}
const second = ({ kernel, task }: Program): number => kernel.threadOf(task.slot, 2)
/** The second thread of the caller doesn't run any more. */
function stands(p: Program, slot = second(p)): void {
  p.world.programs.setRunning(slot, false)
  p.world.processes.stoodStill(p.task.slot)
}
const THREADS: Cases = {
  "a thread does not wait any more": {
    needsThreads: true,
    prepare: sleeper,
    call: (p) => p.world.wakes.endWaitAt(second(p)),
  },
  "a thread does not wait any more, and was woken": {
    needsThreads: true,
    prepare: (p) => {
      sleeper(p)
      p.wakeAt(WORD, 1)
    },
    call: (p) => p.world.wakes.endWaitAt(second(p)),
  },
  "say again that a thread was woken": { call: (p) => p.world.wakes.wakeAgain(p.task.slot) },
  "the last thread of a stopped program stands still": {
    prepare: (p) => {
      thread(p)
      p.world.programs.setRunning(second(p), true)
      kill(p, Signal.STOP)
    },
    call: (p) => stands(p),
  },
  "one of two threads of a stopped program stands still": {
    prepare: (p) => {
      thread(p)
      for (const slot of [p.task.slot, second(p)]) p.world.programs.setRunning(slot, true)
      kill(p, Signal.STOP)
    },
    call: (p) => stands(p),
  },
  "the last thread stands still, and its parent hears of it": {
    prepare: (p) => {
      handled(p, Signal.CHLD)
      const child = childOf(p)
      p.world.programs.setRunning(child.slot, true)
      p.signalProcess(child.pid, Signal.STOP)
    },
    call: (p) => {
      const [child] = p.children
      p.world.programs.setRunning(child!.slot, false)
      p.world.processes.stoodStill(child!.slot)
    },
  },
  "a thread stands still for one that wants to copy their memory": {
    prepare: (p) => {
      thread(p)
      p.world.programs.setRunning(second(p), true)
      p.world.processes.holdThreads(p.task.slot)
    },
    call: (p) => {
      const { slot } = p.task
      const wakes: number[] = []
      p.kernel.onWake = (woken) => void wakes.push(woken)
      const before = p.kernel.areHeld(slot)
      p.world.programs.setRunning(second(p), false)
      for (const stands of [second(p), slot]) p.world.processes.stoodStill(stands)
      return [before, p.kernel.areHeld(slot), wakes.map((woken) => woken === slot)].join()
    },
  },
  "the end of a thread that no signal may cut short": {
    prepare: (p) => p.world.signals.critical(thread(p), true),
    call: (p) => p.end(second(p), THREAD_OVER),
  },
}

/** The tables of both versions say the same then, however long one took. */
const NEVER_MS = Infinity
/** Longer than the simulated clock has run, within Linux's signed nanosecond limit.
 * `repaired-calls.ts` checks the saturation of larger times, which only Rust implements. */
const BEAT_MS = 4e12
const told = ({ left, every }: AlarmSetting): string => `${left} ${every}`
/** The alarm of the process as it was, and `next` in its place if there is one. */
function exchange({ kernel }: Program, slot: number, next?: AlarmSetting): string {
  const old = { left: NaN, every: NaN }
  const { core } = kernel
  if (core) completed(core.exchangeAlarm(slot, old, next), "exchange the alarm")
  else if (next) setAlarm(comparisonKernel(kernel), slot, next, old)
  else readAlarm(comparisonKernel(kernel), slot, old)
  if (Number.isNaN(old.left + old.every)) throw new Error("nobody told the old alarm")
  return told(old)
}
/** Answers what there was before. */
const alarm = (p: Program, { slot = p.task.slot, left = NEVER_MS, every = 0 } = {}): string =>
  exchange(p, slot, { left, every })
const alarmSet = (p: Program): string => exchange(p, p.task.slot)
/** It should have rung long ago. */
function overdue(p: Program, how: Parameters<typeof alarm>[1] = {}): void {
  alarm(p, how)
  for (const half of [P.AlarmAt, P.AlarmAt + 1]) p.setProcessWord(p.task.home, half, 0)
}
/** The clocks of `setitimer`. */
enum Timer {
  REAL,
  VIRTUAL,
  PROF,
}
/** Seconds and microseconds. */
type Time = readonly [seconds: bigint, rest: bigint]
/** The longest interval a program can request in whole seconds. */
const LONGEST: Time = [2n ** 63n - 1n, 0n]
/** Leave room for the elapsed milliseconds to be represented when the caller reads the old setting. */
const LATER: Time = [BigInt(BEAT_MS / 1000), 0n]
const [NO_TIME, SHORT, QUARTER]: readonly [Time, Time, Time] = [
  [0n, 0n],
  [1n, 1n],
  [0n, 250_000n],
]
const OUTSIDE = { at: -8 } as const
const setting = (left: Time, every: Time): Uint8Array =>
  new Uint8Array(BigInt64Array.from(every.concat(left)).buffer)
const setTimer = (p: Program, left: Time, every: Time = NO_TIME, old?: null | At): Answer =>
  p.call("itimer_set", Timer.REAL, setting(left, every), old)
/** When the alarm has to ring the next time, as the host of the thread hears it. */
function ring({ kernel, task }: Program, slot = task.slot): number {
  const { core } = kernel
  if (!core) return ringAlarm(comparisonKernel(kernel), slot)
  completed(core.ringAlarm(slot), "ring the alarm")
  return alarmOf(kernel, slot)
}
const ALARMS: Cases = {
  "set an alarm": { call: (p) => alarm(p, { every: 250 }) },
  "set it anew": { prepare: (p) => alarm(p, { every: 250 }), call: (p) => alarm(p) },
  "set it anew in another thread": {
    prepare: (p) => {
      thread(p)
      alarm(p, { every: 250 })
    },
    call: (p) => alarm(p, { slot: second(p), every: 100 }),
  },
  "stop the alarm of another thread": {
    prepare: (p) => alarm(p, { slot: thread(p) }),
    call: (p) => alarm(p, { left: 0 }),
  },
  "read an alarm": { prepare: (p) => alarm(p, { every: 250 }), call: alarmSet },
  "read an alarm that is late": { prepare: (p) => overdue(p), call: alarmSet },
  "read an alarm that isn't set": { call: alarmSet },
  "a program sets its alarm": {
    prepare: (p) => setTimer(p, LATER, QUARTER),
    call: (p) => [setTimer(p, SHORT, SHORT), setTimer(p, LONGEST, SHORT, null)].join(),
  },
  "a program sets its alarm in another thread": {
    prepare: (p) => alarm(p, { slot: thread(p), left: BEAT_MS }),
    call: (p) => setTimer(p, SHORT),
  },
  "a program stops its alarm": {
    prepare: (p) => setTimer(p, LATER, QUARTER),
    call: (p) => [setTimer(p, NO_TIME), p.call("itimer_get", Timer.REAL)].join(),
  },
  "a program reads its alarm": {
    prepare: (p) => setTimer(p, LATER, QUARTER),
    call: (p) => p.call("itimer_get", Timer.REAL),
  },
  "a program reads its alarm that is late": {
    prepare: (p) => overdue(p, { every: BEAT_MS }),
    call: (p) => p.call("itimer_get", Timer.REAL),
  },
  "a program asks for clocks that are not there": {
    call: (p) =>
      [Timer.VIRTUAL, Timer.PROF, Timer.PROF + 1, -1]
        .flatMap((which) => [
          p.call("itimer_get", which),
          p.call("itimer_set", which, setting(LATER, NO_TIME)),
        ])
        .join(),
  },
  "a program sets its alarm to a time before 0": {
    prepare: (p) => setTimer(p, LATER),
    call: (p) => [setTimer(p, [-1n, 0n]), setTimer(p, LATER, [-1n, 0n])].join(),
  },
  "a program sets its alarm with a wrong pointer": {
    prepare: (p) => setTimer(p, LATER),
    call: (p) =>
      [
        p.call("itimer_get", Timer.REAL, OUTSIDE),
        p.call("itimer_set", Timer.REAL, OUTSIDE),
        setTimer(p, NO_TIME, NO_TIME, OUTSIDE),
      ].join(),
  },
  "the alarm rings": {
    prepare: (p) => {
      handled(p, KernelSignal.ALRM)
      overdue(p)
    },
    call: (p) => ring(p),
  },
  "the alarm rings, and nobody handles it": { prepare: (p) => overdue(p), call: (p) => ring(p) },
  "the alarm rings, and will again": {
    prepare: (p) => {
      handled(p, KernelSignal.ALRM)
      overdue(p, { every: BEAT_MS })
    },
    // How long until then depends on how long this computer has been on.
    call: (p) => ring(p) > 0,
  },
  "the alarm of another thread doesn't ring here": {
    prepare: (p) => overdue(p, { slot: thread(p) }),
    call: (p) => ring(p),
  },
  "the alarm rings in a thread when the first one has left": {
    prepare: (p) => {
      overdue(p, { slot: thread(p) })
      p.end(p.task.slot, THREAD_OVER)
    },
    call: (p) => ring(p, second(p)),
  },
  "an alarm that isn't due doesn't ring": { prepare: (p) => alarm(p), call: (p) => ring(p) },
  "the thread leaves that sees to the alarm": {
    prepare: (p) => alarm(p, { slot: thread(p) }),
    call: (p) => p.end(second(p), THREAD_OVER),
  },
  "the first thread leaves, and sees to the alarm": {
    prepare: (p) => {
      thread(p)
      alarm(p)
    },
    call: (p) => p.end(p.task.slot, THREAD_OVER),
  },
  "the alarm goes to the next program": {
    prepare: (p) => {
      alarm(p)
      goesOn(p)
    },
    call: (p) => p.end(p.task.slot, 0),
  },
}

export const SIGNAL_CASES: Cases = joined(MASKS, WAITS, PARTS, FORKS, CLAIMS, THREADS, ALARMS)
