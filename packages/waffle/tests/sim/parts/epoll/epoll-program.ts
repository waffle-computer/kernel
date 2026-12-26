/** The program that changes an epoll, its parent that waits for news, and the page that ends one of them and writes. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import {
  Ctl,
  EpollBit,
  Epolls,
  Errno,
  type Kernel,
  KernelRows,
  ModuleRows,
  P,
  PAGE_OWNER,
  Ready,
} from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { pipesOfPage, useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Rules, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { PartProperty } from "../rules.ts"
import {
  formatTables,
  TABLES_BYTES,
  type Tables,
  tablesFor,
  tablesForPage,
  usedRows,
} from "../tables.ts"
import { type EpollCalls, epollCallsFor, pipeBehind } from "./calls.ts"
import {
  type EpollPlan,
  halfOf,
  MOST,
  N,
  newNumber,
  oldNumber,
  PARENT,
  PROGRAM,
  Saw,
  Trigger,
  upperHalfOf,
  WATCHES,
} from "./plan.ts"
import { check } from "./rules.ts"
import { brokenEpolls } from "./watches.ts"

/** The first process is the parent, and has started the other one. Both have the same descriptors. */
const [PARENT_SLOT, PROGRAM_SLOT] = [0, 1] as const
const [FROM, TO, EPOLL] = [0, 1, 2] as const
/** Each watch is of a descriptor of its own. */
const fdOf = (which: number): number => (which === 0 ? FROM : EPOLL + which)
const EVENTS: Readonly<Record<Trigger, number>> = {
  [Trigger.LEVEL]: Ready.In,
  [Trigger.EDGE]: Ready.In | EpollBit.ET,
  [Trigger.ONESHOT]: Ready.In | EpollBit.ONESHOT,
}
/** Longer than anybody is put aside. By then everybody has done what they can. */
const LONG_MS = 1000

const NONBLOCK = 4
/** As `fcntl` does it. The core in Rust asks the open file whether a read may wait. */
function neverWaitFor(kernel: Kernel, fd: number): void {
  const { FILE_BASE, F } = KernelRows
  const word = FILE_BASE + kernel.file(PARENT_SLOT, fd) * F.WORDS + F.Flags
  kernel.update(() => kernel.set(word, kernel.words[word]! | NONBLOCK))
}
const byte = new Uint8Array(1)
/** A process that is there until the end. */
const survivorOf = ({ ends }: EpollPlan): number => (ends === PARENT ? PROGRAM_SLOT : PARENT_SLOT)
const write = (kernel: Kernel, slot: number): number =>
  kernel.writePipe(slot, pipeBehind(kernel, slot, TO), false, byte)
function heardNow(epolls: Epolls, slot: number): readonly number[] {
  const heard: number[] = []
  epolls.wait(slot, EPOLL, MOST, true, (_index, _events, number) => {
    heard.push(halfOf(number))
  })
  return heard
}

/** Answers 0 when it got what was there. */
function read(calls: EpollCalls, hasBytes: boolean): number {
  const count = calls.read(FROM, new Uint8Array(MOST))
  return count === (hasBytes ? 1 : -Errno.AGAIN) ? 0 : count
}
function callsOf({ wasm }: Context<EpollPlan>, { kernel }: Tables, slot: number): EpollCalls {
  if (wasm) useRust(kernel, wasm)
  return epollCallsFor(kernel, slot, wasm !== undefined)
}
function change(context: Context<EpollPlan>, tables: Tables): void {
  const { plan, note, atRisk } = context
  const { reads, hasBytes, how, which, now } = plan
  const calls = callsOf(context, tables, PROGRAM_SLOT)
  tables.kernel.mutex.chaos = atRisk
  if (reads) return note(N.CHANGED, read(calls, hasBytes))
  const number = newNumber(which)
  const upper = upperHalfOf(number)
  note(N.CHANGED, calls.control(EPOLL, how, fdOf(which), EVENTS[now], number, upper))
}
function hear(context: Context<EpollPlan>, tables: Tables): void {
  const { plan, note } = context
  const calls = callsOf(context, tables, PARENT_SLOT)
  const tell = (number: number, upper: number, events: number) =>
    note(N.TOLD, number, events, upper)
  note(N.HEARD, calls.wait(EPOLL, plan.most, tell))
}
async function endAndWrite(context: Context<EpollPlan>): Promise<void> {
  const { plan, memories, note, terminate, gone, beMainThread, wasm } = context
  const rest = () => new Promise((resolve) => void setTimeout(resolve, LONG_MS))
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  new Epolls(kernel)
  if (wasm) useRustInPage(kernel, wasm)
  await rest()
  const { ends } = plan
  if (ends !== undefined) {
    terminate(ends)
    await new Undertaker(kernel, files).find({ number: ends, gone: gone(ends) })
    note(N.BURIED)
    await rest()
  }
  note(N.WRITES)
  const slot = survivorOf(plan)
  if (!wasm) return void (await kernel.whenTaken(() => write(kernel, slot)))
  const pipes = pipesOfPage(kernel, wasm, slot)
  await kernel.whenFree(() => pipes.write(TO, byte))
}

/** Nobody may ask the kernel anything then. It would go round for ever on a list that leads in a circle. */
function isBroken(rules: Rules, { words }: Kernel): boolean {
  const [wrong] = brokenEpolls(words)
  rules.always(
    PartProperty.TABLES,
    wrong === undefined,
    "the tables of an epoll do not fit together",
    wrong,
  )
  return wrong !== undefined
}

const { EPOLL_BASE, Epoll, MAX_EPOLLS, MAX_WATCHES, Watch, WATCH_BASE } = ModuleRows
const isIn = (address: number, base: number, words: number): boolean =>
  address >= base && address < base + words
/** The first pipe is the only one. */
const TAIL = KernelRows.PIPE_BASE + KernelRows.I.Tail
class EpollWatch extends CallWatch {
  /**
   * A row that is no watch yet is filled in without a note, because nobody relies on it. So these words count only while the row
   * belongs to an epoll, or when that changes.
   */
  private isOfWatch(address: number): boolean {
    if (!isIn(address, WATCH_BASE, MAX_WATCHES * Watch.WORDS)) return false
    const owner = address - ((address - WATCH_BASE) % Watch.WORDS) + Watch.Epoll
    return address === owner || this.watching.peek(owner) !== 0
  }
  /** Also from whoever undoes a change, with an atomic store for each word. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const isAboutNews =
      address === TAIL ||
      isIn(address, EPOLL_BASE, MAX_EPOLLS * Epoll.WORDS) ||
      this.isOfWatch(address)
    if (isAboutNews) this.watching.note(Saw.WORD, address)
  }
}

export const subject: Subject<EpollPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { old, hasBytes, isHeard }) {
    formatTables(memory!)
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const epolls = new Epolls(kernel)
    const parent = kernel.createHost(PARENT)
    kernel.pipe(parent, false)
    neverWaitFor(kernel, FROM)
    epolls.create(parent, false)
    for (let which = 0; which <= WATCHES; which++) {
      if (which > 0) kernel.dup(parent, FROM, 0, false, false)
      if (which === WATCHES) continue
      const number = oldNumber(which)
      const upper = upperHalfOf(number)
      epolls.control(parent, EPOLL, Ctl.ADD, fdOf(which), EVENTS[old], number, upper)
    }
    if (hasBytes) write(kernel, parent)
    if (isHeard) heardNow(epolls, parent)
    kernel.setProc(kernel.fork(parent), P.Worker, PROGRAM)
  },
  act(context) {
    const { me, memories } = context
    if (me === PROGRAM) return change(context, tablesFor(memories[0]!, me))
    if (me === PARENT) return hear(context, tablesFor(memories[0]!, me))
    return endAndWrite(context)
  },
  watch: (watching) => new EpollWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const epolls = new Epolls(kernel)
    if (isBroken(rules, kernel)) return
    const slot = survivorOf(plan)
    const later = [heardNow(epolls, slot), heardNow(epolls, slot)]
    write(kernel, slot)
    later.push(heardNow(epolls, slot))
    if (isBroken(rules, kernel)) return
    // Both have the epoll, unless one has ended already.
    if (plan.ends !== PROGRAM) kernel.end(PROGRAM_SLOT, 0)
    if (plan.ends !== PARENT) kernel.end(PARENT_SLOT, 0)
    const left = {
      epolls: usedRows(kernel.words, EPOLL_BASE, MAX_EPOLLS, Epoll.WORDS, Epoll.State),
      watches: usedRows(kernel.words, WATCH_BASE, MAX_WATCHES, Watch.WORDS, Watch.Epoll),
    }
    check(rules, notes, plan, memory!, { later, left })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
