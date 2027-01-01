/** Programs at a terminal, each in a Worker of its own. They call the tables as the imports of a program do. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { Condemned, WaitFor } from "../../../../kernel/tables/process.ts"
import { Errno, P, Signal, WOULD_BLOCK } from "../../../../kernel/tables/layout.ts"
import { Ioctl } from "../../../../kernel/tables/termios.ts"
import { AtTerminalInRust } from "../../rust/at-terminal.ts"
import { ProgramInRust } from "../../rust/program.ts"
import type { Run } from "../runs.ts"
import type { Context } from "../../threads.ts"
import { hostOf } from "../host.ts"
import {
  exitOf,
  isEnding,
  isStopped,
  noteCalls,
  processWord,
  sleepWhile,
  timesCalled,
  untilWoken,
} from "../tables.ts"
import { callsOf, isTypedLetter, lettersTyped, runsIn } from "./letters.ts"
import {
  Asks,
  changesGroups,
  FIRST_PROGRAM,
  N,
  setsMode,
  SHELLS_GROUP,
  type TerminalPlan,
  type Writer,
} from "./plan.ts"
import { FD, LEADER, leaderOf, PAGES_OWN, settingsOf, slotOf } from "./tables.ts"

const READ_BYTES = 1000
/** More than anybody can get from a terminal that works. */
const MOST_RUNS = 200
/** It has to leave: a signal has ended its process. */
class Left {}

/** Before each call, and after each wait. One that is stopped sleeps on until it goes on. */
function checked(kernel: WorkerInRust, slot: number): void {
  while (isStopped(kernel, slot)) {
    noteCalls(kernel, slot)
    // It may have been told to go on before that.
    if (isStopped(kernel, slot)) untilWoken(kernel, slot)
  }
  if (isEnding(kernel, slot)) throw new Left()
}
/** Makes a call again whenever something has happened, until there is an answer. */
function through(
  note: Context<TerminalPlan>["note"],
  kernel: WorkerInRust,
  slot: number,
  call: () => number,
  until: () => number = () => Infinity,
): number {
  for (;;) {
    checked(kernel, slot)
    const answer = call()
    note(N.RETURNED)
    if (answer !== WOULD_BLOCK) return answer
    // The signal may have come before the call could note that it waits.
    if (!isEnding(kernel, slot)) untilWoken(kernel, slot, until())
  }
}
/** Says for all bytes who wrote them, and where they no longer count on. */
export function tell(
  note: Context<TerminalPlan>["note"],
  what: N,
  bytes: Uint8Array,
  goesOn = false,
): void {
  note(what, bytes.length, Number(goesOn))
  const each = ({ writer, first, length }: Run): void => note(N.RUN, writer, first, length)
  for (const run of runsIn(bytes).slice(0, MOST_RUNS)) each(run)
}

function write({ me, note }: Context<TerminalPlan>, kernel: WorkerInRust, writer: Writer): void {
  const slot = slotOf(me - FIRST_PROGRAM)
  const calls = new AtTerminalInRust(kernel, slot, FD, () => note(N.AGAIN))
  /** One call, and how much of it went in, or an errno when nothing did. */
  const call = (bytes: Uint8Array): number => {
    let [done, isTold] = [0, false]
    const step = (): number => {
      note(N.WRITES, bytes.length - done)
      return calls.write(bytes, done)
    }
    calls.begin(bytes.length)
    try {
      while (done < bytes.length) {
        const wrote = through(note, kernel, slot, step)
        note(N.WROTE, wrote)
        if (wrote < 0) return done || wrote
        done += wrote
      }
      return done
    } catch (error) {
      isTold = error instanceof Condemned
      throw error
    } finally {
      // One that was told to stop is out already, and the rules of the lock must not take this for something that it does.
      if (!isTold) {
        note(N.LEAVES)
        calls.end()
        note(N.RETURNED)
      }
    }
  }
  for (const bytes of callsOf(writer, me - FIRST_PROGRAM)) {
    for (let sent = 0; sent < bytes.length;) {
      if (writer.polls) {
        calls.begin()
        through(note, kernel, slot, () => calls.pollRoom())
        calls.end()
        note(N.RETURNED)
      }
      const wrote = call(bytes.subarray(sent))
      if (wrote < 0 && wrote !== -Errno.AGAIN) return note(N.FAILED, wrote)
      sent += Math.max(0, wrote)
    }
  }
  note(N.DONE)
}
/** Reads until it has as many letters as are typed. When some were thrown away, it waits for more until the terminal is shut. */
function read({ me, plan, note }: Context<TerminalPlan>, kernel: WorkerInRust): void {
  const slot = slotOf(me - FIRST_PROGRAM)
  const calls = new AtTerminalInRust(kernel, slot, FD, () => note(N.AGAIN))
  const into = new Uint8Array(READ_BYTES)
  /** One call, and how many letters it got, or `undefined` when that was nothing. */
  const call = (): number | undefined => {
    calls.begin()
    for (let [done, letters] = [0, 0]; ;) {
      let goesOn = false
      const step = (): number => {
        note(N.READS, into.length - done)
        const got = calls.read(into.subarray(done))
        goesOn = got.goesOn
        return got.count
      }
      const count = through(note, kernel, slot, step, () => calls.until)
      if (count < 0 || (count === 0 && done === 0)) return void note(N.FAILED, count)
      const got = into.subarray(done, done + count)
      if (count > 0) tell(note, N.GOT, got, goesOn)
      else note(N.READ_ENDS)
      letters += got.filter(isTypedLetter).length
      done += count
      if (goesOn) continue
      calls.end()
      note(N.RETURNED)
      return letters
    }
  }
  for (let left = lettersTyped(plan); left > 0;) {
    const letters = call()
    if (letters === undefined) return
    left -= letters
  }
  note(N.DONE)
}
/** What a program does in its Worker, until it is through or a signal ends it. */
function live(
  { note }: Context<TerminalPlan>,
  kernel: WorkerInRust,
  slot: number,
  run: () => void,
) {
  const host = hostOf(kernel)
  host.begin()
  const end = (status: number): void => {
    host.end(slot, status)
    note(N.RETURNED)
  }
  note(N.BEGINS, processWord(kernel, slot, P.Group))
  try {
    run()
    end(0)
  } catch (error) {
    if (!(error instanceof Left)) throw error
    note(N.KILLED)
    end(exitOf(kernel, slot))
  }
}

const REQUESTS = {
  [Asks.GROUP]: Ioctl.TIOCSPGRP,
  [Asks.MODE]: Ioctl.TCSETS,
  [Asks.FRESH]: Ioctl.TCSETSF,
  [Asks.DROP]: Ioctl.TCFLSH,
} as const
/** `nanosleep`. */
function rest(
  note: Context<TerminalPlan>["note"],
  kernel: WorkerInRust,
  slot: number,
  ms: number,
): void {
  const end = performance.now() + ms
  const step = (): number => {
    if (performance.now() >= end) return 0
    noteCalls(kernel, slot)
    return WOULD_BLOCK
  }
  through(note, kernel, slot, step, () => end)
}
/** Asks for groups and settings. In the end it brings the reader to the front, lets all go on, and waits for them. */
function lead({ plan, note }: Context<TerminalPlan>, kernel: WorkerInRust): void {
  const host = hostOf(kernel)
  const calls = new AtTerminalInRust(kernel, LEADER, FD, () => note(N.AGAIN))
  const groups = Array.from(new Set(plan.groups))
  const pidOf = (group: number): number => processWord(kernel, leaderOf(plan, group), P.Pid)
  const pids = new Map([SHELLS_GROUP].concat(groups).map((group) => [group, pidOf(group)]))
  const toldWith = (what: Asks, value: number): Int32Array | undefined => {
    if (what === Asks.GROUP) return Int32Array.of(pids.get(value)!)
    return setsMode(what) ? settingsOf(value, plan.holdsBack) : undefined
  }
  const ask = (what: Asks, value: number): void => {
    const told = toldWith(what, value)
    calls.begin()
    const step = (): number => {
      note(N.ASKS, value, what)
      return calls.ask(REQUESTS[what], told, value)
    }
    const answer = through(note, kernel, LEADER, step)
    calls.end()
    if (answer === 0) note(N.HAS, value, what)
    else note(N.REFUSED, value, what, -answer)
  }
  for (const { afterMs, what, value } of plan.asks) {
    rest(note, kernel, LEADER, afterMs)
    ask(what, value)
  }
  if (changesGroups(plan)) {
    ask(Asks.GROUP, plan.reads ? plan.groups.at(-1)! : groups[0]!)
    for (const group of groups) {
      host.killGroup(pids.get(group)!, Signal.CONT)
      note(N.RETURNED)
    }
  }
  const out = new Int32Array(2)
  const wait = (): number => host.wait(LEADER, WaitFor.Any, 0, true, out)
  while (through(note, kernel, LEADER, wait) === 0);
  note(N.DONE)
}

/** Whether the page has told this Worker to stop. It changes nothing any more then. */
function untilTold({ note }: Context<TerminalPlan>, run: () => void): void {
  try {
    run()
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
    note(N.TOLD)
  }
}
export function runProgram(context: Context<TerminalPlan>, kernel: WorkerInRust): void {
  const program = context.me - FIRST_PROGRAM
  const writer = context.plan.writers[program]
  const run = () => (writer ? write(context, kernel, writer) : read(context, kernel))
  untilTold(context, () => live(context, kernel, slotOf(program), run))
}
export function runShell(context: Context<TerminalPlan>, kernel: WorkerInRust): void {
  untilTold(context, () => live(context, kernel, LEADER, () => lead(context, kernel)))
}
/** Another Worker, which only sends signals. Every signal comes from a process, and here that is the page's own. */
export function runSender({ plan, note }: Context<TerminalPlan>, kernel: WorkerInRust): void {
  hostOf(kernel).begin()
  const sender = new ProgramInRust(kernel, PAGES_OWN)
  const pids = plan.groups.map((_, program) => processWord(kernel, slotOf(program), P.Pid))
  for (const { to, afterMs, signal } of plan.sends) {
    for (const end = performance.now() + afterMs; performance.now() < end;)
      sleepWhile(kernel, timesCalled(kernel), end - performance.now())
    note(N.SENDS, to, signal)
    sender.kill(pids[to]!, signal)
    note(N.RETURNED)
  }
}
