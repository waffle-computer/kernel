/** The program that changes an epoll, its parent that waits for news, and the page that ends the program and writes. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import {
  Ctl,
  EpollBit,
  Epolls,
  Errno,
  F,
  type Kernel,
  KernelRows,
  ModuleRows,
  P,
  PAGE_OWNER,
  Ready,
} from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import {
  formatTables,
  TABLES_BYTES,
  type Tables,
  tablesFor,
  tablesForPage,
  untilAnswered,
  usedRows,
} from "../tables.ts"
import {
  type EpollPlan,
  N,
  newNumber,
  oldNumber,
  PARENT,
  PROGRAM,
  Saw,
  Trigger,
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
/** More than there are watches, or bytes. */
const MOST = 8
/** Longer than anybody is put aside. By then everybody has done what they can. */
const LONG_MS = 1000

const byte = new Uint8Array(1)
const write = (kernel: Kernel): number =>
  kernel.writePipe(
    PARENT_SLOT,
    kernel.fileWord(kernel.file(PARENT_SLOT, TO), F.Target),
    false,
    byte,
  )
function heardNow(epolls: Epolls): readonly number[] {
  const heard: number[] = []
  epolls.wait(PARENT_SLOT, EPOLL, MOST, true, (_index, _events, number) => void heard.push(number))
  return heard
}

/** Answers 0 when it got what was there. */
function read(kernel: Kernel, hasBytes: boolean): number {
  const pipe = kernel.fileWord(kernel.file(PROGRAM_SLOT, FROM), F.Target)
  const count = kernel.readPipe(PROGRAM_SLOT, pipe, true, new Uint8Array(MOST))
  return count === (hasBytes ? 1 : -Errno.AGAIN) ? 0 : count
}
function change({ plan, note, atRisk }: Context<EpollPlan>, { kernel }: Tables): void {
  const { reads, hasBytes, how, which, now } = plan
  const epolls = new Epolls(kernel)
  kernel.mutex.chaos = atRisk
  if (reads) return note(N.CHANGED, read(kernel, hasBytes))
  const [fd, number] = [fdOf(which), newNumber(which)]
  note(N.CHANGED, epolls.control(PROGRAM_SLOT, EPOLL, how, fd, EVENTS[now], number, 0))
}
function hear({ note }: Context<EpollPlan>, { kernel }: Tables): void {
  const epolls = new Epolls(kernel)
  const tell = (_index: number, events: number, number: number) => note(N.TOLD, number, events)
  const wait = () => epolls.wait(PARENT_SLOT, EPOLL, MOST, false, tell)
  note(N.HEARD, untilAnswered(kernel, PARENT_SLOT, wait))
}
async function endAndWrite(context: Context<EpollPlan>): Promise<void> {
  const { plan, memories, note, terminate, gone, beMainThread } = context
  const rest = () => new Promise((resolve) => void setTimeout(resolve, LONG_MS))
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  new Epolls(kernel)
  await rest()
  if (plan.ends) {
    terminate(PROGRAM)
    await new Undertaker(kernel, files).find({ number: PROGRAM, gone: gone(PROGRAM) })
    note(N.BURIED)
    await rest()
  }
  note(N.WRITES)
  await kernel.whenTaken(() => write(kernel))
}

const { EPOLL_BASE, Epoll, MAX_EPOLLS, MAX_WATCHES, Watch, WATCH_BASE } = ModuleRows
const isIn = (address: number, base: number, words: number): boolean =>
  address >= base && address < base + words
/** The first pipe is the only one. */
const TAIL = KernelRows.PIPE_BASE + KernelRows.I.Tail
class EpollWatch extends CallWatch {
  /** Also from whoever undoes a change, with an atomic store for each word. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const isAboutNews =
      address === TAIL ||
      isIn(address, EPOLL_BASE, MAX_EPOLLS * Epoll.WORDS) ||
      isIn(address, WATCH_BASE, MAX_WATCHES * Watch.WORDS)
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
    epolls.create(parent, false)
    for (let which = 0; which <= WATCHES; which++) {
      if (which > 0) kernel.dup(parent, FROM, 0, false, false)
      if (which === WATCHES) continue
      epolls.control(parent, EPOLL, Ctl.ADD, fdOf(which), EVENTS[old], oldNumber(which), 0)
    }
    if (hasBytes) write(kernel)
    if (isHeard) heardNow(epolls)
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
    const wrong = Array.from(brokenEpolls(kernel.words))
    const later = [heardNow(epolls), heardNow(epolls)]
    write(kernel)
    later.push(heardNow(epolls))
    wrong.push(...brokenEpolls(kernel.words))
    // The program has the epoll too, unless it has ended already.
    if (!plan.ends) kernel.end(PROGRAM_SLOT, 0)
    kernel.end(PARENT_SLOT, 0)
    const left = {
      epolls: usedRows(kernel.words, EPOLL_BASE, MAX_EPOLLS, Epoll.WORDS, Epoll.State),
      watches: usedRows(kernel.words, WATCH_BASE, MAX_WATCHES, Watch.WORDS, Watch.Epoll),
    }
    check(rules, notes, plan, memory!, { later, wrong, left })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
