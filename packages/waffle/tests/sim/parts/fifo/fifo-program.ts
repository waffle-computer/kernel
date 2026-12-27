/** Programs at one name and a page that takes back the files of a lost Worker. */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { Access, Fifos, P, ProcState, Signal } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { coreAlone, useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called } from "../calls.ts"
import { signalCallsFor } from "../mask/calls.ts"
import { nameOf } from "../names.ts"
import { sceneOf, setWorkerOf } from "../scene.ts"
import {
  formatTables,
  PAGES_WORKER,
  processWord,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
} from "../tables.ts"
import { callsFor } from "./calls.ts"
import {
  BOTH,
  BYTES,
  type FifoPlan,
  FIRST,
  letterOf,
  N,
  pageOf,
  Saw,
  SIGNAL,
  slotOf,
  type Visit,
} from "./plan.ts"
import { check } from "./rules.ts"
import { FifoWatch } from "./watch.ts"

type Run = Context<FifoPlan>
type Calls = ReturnType<typeof callsFor>
const LONG_MS = 1000

function worked(answer: number): void {
  if (answer !== 0) throw new Error(`change of the FIFO name failed with ${answer}`)
}

function transfer({ note, me }: Run, calls: Calls, fd: number, visit: Visit, index: number): void {
  const first = letterOf(me, index)
  if (visit.access & Access.Write) {
    note(N.WRITES, first)
    note(N.WROTE, calls.write(fd, Uint8Array.of(first, first + 1)))
  }
  // A blocking O_RDWR reader could wait for itself when somebody else took its bytes.
  if (!(visit.access & Access.Read) || (visit.access === BOTH && !visit.nonblock)) return
  const into = new Uint8Array(BYTES)
  note(N.READS)
  const count = calls.read(fd, into)
  note(N.READ, count, into[0], into[1])
}

function run(context: Run): void {
  const { me, plan, note, memories, wasm } = context
  const tables = tablesFor(memories[0]!, me)
  const { kernel } = tables
  const slot = slotOf(me)
  if (wasm) useRust(kernel, wasm)
  const calls = callsFor(tables, slot, wasm?.memory)
  const signals = signalCallsFor(tables, slot, slot, wasm !== undefined)
  const interrupted = (): boolean => {
    const signal = signals.claim()
    if (signal) note(N.HANDLES, signal)
    return signal !== 0
  }
  if (plan.interrupt && me !== FIRST)
    note(N.SENT, signals.kill(processWord(kernel, slotOf(FIRST), P.Pid), SIGNAL))
  for (const [index, visit] of plan.programs[me]!.entries()) {
    if (visit.replace) {
      worked(calls.remove())
      worked(calls.make())
    }
    note(N.OPENS, index)
    const fd = calls.open(visit, interrupted)
    note(N.OPENED, fd)
    if (fd < 0) continue
    if (visit.io) transfer(context, calls, fd, visit, index)
    if (visit.keep) break
    note(N.CLOSES)
    note(N.CLOSED, kernel.close(slot, fd))
  }
  note(N.ENDS)
  kernel.end(slot, 0)
  note(N.GONE)
}

/** The timer lets an unmatched open stay asleep until the other programs have done all they can. */
async function page({
  plan,
  memories,
  wasm,
  beMainThread,
  gone,
  isGone,
  terminate,
  note,
}: Run): Promise<void> {
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  if (wasm) useRustInPage(kernel, wasm)
  else new Fifos(kernel)
  const undertaker = new Undertaker(kernel, files)
  const bury = async (number: number): Promise<void> => {
    await undertaker.find({ number, gone: gone(number) })
    note(N.BURIED, number)
  }
  const wait = () => new Promise<void>((resolve) => void setTimeout(resolve, LONG_MS))
  const { ends } = plan
  // A Worker can die with the lock while the page is still burying another one.
  const dying = ends === undefined ? undefined : bury(ends)
  if (dying) await Promise.race([dying, wait()])
  await wait()
  note(N.FINISH)
  const left = Array.from(plan.programs.keys()).filter(
    (number) => processWord(kernel, slotOf(number), P.State) === (ProcState.Running as number),
  )
  const burials = left.map((number) => {
    const burial = number === ends ? dying : bury(number)
    terminate(number)
    return burial
  })
  await Promise.all(burials)
  // Recovery can end the process before it frees the Worker number. A normal exit needs no burial.
  if (ends !== undefined && isGone(ends)) await dying
}

export const subject: Subject<FifoPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], plan, alone) {
    formatTables(memory!)
    const scene = sceneOf(memory!, PAGES_WORKER, alone)
    const host = scene.host()
    const tables = tablesFor(memory!, PAGES_WORKER)
    if (alone) tables.kernel.core = coreAlone(tables.kernel, alone)
    worked(callsFor(tables, host, alone?.memory).make())
    for (const actor of plan.programs.keys()) {
      const slot = scene.fork(host)
      setWorkerOf(memory!, slot, actor)
      scene.ignores(slot, Signal.PIPE)
      if (actor === FIRST && plan.interrupt) scene.handles(slot, SIGNAL)
    }
  },
  act: (context) => (context.me === pageOf(context.plan) ? page(context) : run(context)),
  watch: (watching) => new FifoWatch(watching),
  check: (rules, { notes, plan, memories }) => check(rules, notes, plan, memories[0]!),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
