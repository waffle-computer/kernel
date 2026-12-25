/** Programs at a terminal, each in a Worker of its own. They call the tables as the imports of a program do. */
import {
  Access,
  Condemned,
  Errno,
  Ioctl,
  type Kernel,
  newRead,
  P,
  Signal,
  TermiosWord,
  WaitFor,
  WORD_BYTES,
  WOULD_BLOCK,
} from "../../../kernel/core.ts"
import type { Run } from "../runs.ts"
import type { Context } from "../../threads.ts"
import { untilWoken } from "../tables.ts"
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
import { FD, LEADER, leaderOf, settingsOf, slotOf, type Tables, TERMINAL } from "./tables.ts"

const READ_BYTES = 1000
/** More than anybody can get from a terminal that works. */
const MOST_RUNS = 200
/** It has to leave: a signal has ended its process. */
class Left {}

/** Before each call, and after each wait. One that is stopped sleeps on until it goes on. */
function checked(kernel: Kernel, slot: number): void {
  while (kernel.isStopped(slot)) if (kernel.blockWhileStopped(slot) !== 0) untilWoken(kernel, slot)
  if (kernel.isEnding(slot)) throw new Left()
}
/** Makes a call again whenever something has happened, until there is an answer. */
function through(
  kernel: Kernel,
  slot: number,
  call: () => number,
  until: () => number = () => Infinity,
): number {
  for (;;) {
    checked(kernel, slot)
    const answer = call()
    if (answer !== WOULD_BLOCK) return answer
    // The signal may have come before the call could note that it waits.
    if (!kernel.isEnding(slot)) untilWoken(kernel, slot, until())
  }
}
/** Says for all bytes who wrote them, and where they no longer count on. */
export function tell(note: Context<TerminalPlan>["note"], what: N, bytes: Uint8Array): void {
  note(what, bytes.length)
  const each = ({ writer, first, length }: Run): void => note(N.RUN, writer, first, length)
  for (const run of runsIn(bytes).slice(0, MOST_RUNS)) each(run)
}

function write(
  { me, note }: Context<TerminalPlan>,
  { kernel, terminals }: Tables,
  writer: Writer,
): void {
  const { piece, polls } = writer
  const slot = slotOf(me - FIRST_PROGRAM)
  const file = kernel.file(slot, FD)
  const offer = (bytes: Uint8Array, goesOn: boolean) => (): number => {
    note(N.WRITES, bytes.length)
    return terminals.write(slot, file, polls, bytes, goesOn)
  }
  /** One call, and how much of it went in, or an errno when nothing did. */
  const call = (bytes: Uint8Array): number => {
    let [done, isTold] = [0, false]
    try {
      while (done < bytes.length) {
        const end = Math.min(bytes.length, done + piece - (done % piece))
        const step = offer(bytes.subarray(done, end), end < bytes.length)
        const wrote = through(kernel, slot, step)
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
      if (!isTold) note(N.LEAVES)
      if (terminals.isWriting(slot, TERMINAL)) terminals.endWrite(slot, TERMINAL)
    }
  }
  const room = { fd: FD, want: Access.Write, revents: 0 }
  for (const bytes of callsOf(writer, me - FIRST_PROGRAM)) {
    for (let sent = 0; sent < bytes.length;) {
      if (polls) through(kernel, slot, () => kernel.poll(slot, [room], false))
      const wrote = call(bytes.subarray(sent))
      if (wrote < 0 && wrote !== -Errno.AGAIN) return note(N.FAILED, wrote)
      sent += Math.max(0, wrote)
    }
  }
  note(N.DONE)
}
/** Reads until it has as many letters as are typed. When some were thrown away, it waits for more until the terminal is shut. */
function read({ me, plan, note }: Context<TerminalPlan>, { kernel, terminals }: Tables): void {
  const slot = slotOf(me - FIRST_PROGRAM)
  const file = kernel.file(slot, FD)
  const into = new Uint8Array(READ_BYTES)
  for (let left = lettersTyped(plan); left > 0;) {
    const state = newRead()
    const step = (): number => {
      note(N.READS, into.length)
      return terminals.read(slot, file, false, into, state)
    }
    const count = through(kernel, slot, step, () => state.until)
    if (count <= 0) return note(N.FAILED, count)
    const got = into.subarray(0, count)
    tell(note, N.GOT, got)
    left -= got.filter(isTypedLetter).length
  }
  note(N.DONE)
}
/** What a program does in its Worker, until it is through or a signal ends it. */
function live({ note }: Context<TerminalPlan>, kernel: Kernel, slot: number, run: () => void) {
  kernel.begin()
  note(N.BEGINS, kernel.proc(slot, P.Group))
  try {
    run()
    kernel.end(slot, 0)
  } catch (error) {
    if (!(error instanceof Left)) throw error
    note(N.KILLED)
    kernel.end(slot, kernel.exitOf(slot))
  }
}

const REQUESTS = {
  [Asks.GROUP]: Ioctl.TIOCSPGRP,
  [Asks.MODE]: Ioctl.TCSETS,
  [Asks.FRESH]: Ioctl.TCSETSF,
  [Asks.DROP]: Ioctl.TCFLSH,
} as const
/** `nanosleep`. */
function rest(kernel: Kernel, slot: number, ms: number): void {
  const end = performance.now() + ms
  const step = (): number => (performance.now() < end ? kernel.blockUntil(slot) : 0)
  through(kernel, slot, step, () => end)
}
/** Asks for groups and settings. In the end it brings the reader to the front, lets all go on, and waits for them. */
function lead({ plan, note }: Context<TerminalPlan>, { kernel, terminals }: Tables): void {
  const file = kernel.file(LEADER, FD)
  const view = new DataView(new ArrayBuffer(TermiosWord.WORDS * WORD_BYTES))
  const groups = Array.from(new Set(plan.groups))
  const pidOf = (group: number): number => kernel.proc(leaderOf(plan, group), P.Pid)
  const pids = new Map([SHELLS_GROUP].concat(groups).map((group) => [group, pidOf(group)]))
  const ask = (what: Asks, value: number): void => {
    if (what === Asks.GROUP) view.setInt32(0, pids.get(value)!, true)
    if (setsMode(what))
      for (const [i, word] of settingsOf(value, plan.holdsBack).entries())
        view.setInt32(i * WORD_BYTES, word, true)
    const argument = what === Asks.DROP ? value : 0
    const step = (): number => {
      note(N.ASKS, value, what)
      return terminals.ioctl(LEADER, file, REQUESTS[what], argument, view)
    }
    const answer = through(kernel, LEADER, step)
    if (answer === 0) note(N.HAS, value, what)
    else note(N.REFUSED, value, what, -answer)
  }
  for (const { afterMs, what, value } of plan.asks) {
    rest(kernel, LEADER, afterMs)
    ask(what, value)
  }
  if (changesGroups(plan)) {
    ask(Asks.GROUP, plan.reads ? plan.groups.at(-1)! : groups[0]!)
    for (const group of groups) kernel.killGroup(pids.get(group)!, Signal.CONT)
  }
  const out = new Int32Array(2)
  const wait = (): number => kernel.wait(LEADER, WaitFor.Any, 0, true, out)
  while (through(kernel, LEADER, wait) === 0);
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
export function runProgram(context: Context<TerminalPlan>, tables: Tables): void {
  const program = context.me - FIRST_PROGRAM
  const writer = context.plan.writers[program]
  const run = () => (writer ? write(context, tables, writer) : read(context, tables))
  untilTold(context, () => live(context, tables.kernel, slotOf(program), run))
}
export function runShell(context: Context<TerminalPlan>, tables: Tables): void {
  untilTold(context, () => live(context, tables.kernel, LEADER, () => lead(context, tables)))
}
/** Another Worker, which only sends signals. */
export function runSender({ plan, note }: Context<TerminalPlan>, { kernel }: Tables): void {
  kernel.begin()
  const pids = plan.groups.map((_, program) => kernel.proc(slotOf(program), P.Pid))
  for (const { to, afterMs, signal } of plan.sends) {
    for (const end = performance.now() + afterMs; performance.now() < end;)
      kernel.sleep(kernel.workerWake, end - performance.now())
    note(N.SENDS, to, signal)
    kernel.kill(pids[to]!, signal)
  }
}
