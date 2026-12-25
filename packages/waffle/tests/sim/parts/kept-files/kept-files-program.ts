/** The two threads of one process and the process at the other ends of the pipes, each in a Worker of its own. */
import {
  BLOCK_BYTES,
  Job,
  type Kernel,
  KernelRows as K,
  P,
  PAGE_OWNER,
  THREAD_OVER,
} from "../../../kernel/core.ts"
import { rest } from "../../lock/rest.ts"
import { Seen } from "../../lock/watch.ts"
import { useRust } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { LETTERS } from "../runs.ts"
import { AT, formatTables, PAGES_WORKER, TABLES_BYTES, tablesFor, usedRows } from "../tables.ts"
import { type KeptCalls, keptCallsFor, ToldToLeave } from "./calls.ts"
import { CALLER, HELPER, type KeptPlan, N, PARTNER, PIPES, Place, Saw } from "./plan.ts"
import { check } from "./rules.ts"

/** The shell has the first row. It starts both processes, and then the first of them starts its thread. */
const [HOME_SLOT, PARTNER_SLOT, HELPER_SLOT] = [1, 2, 3] as const
/** Each pipe has two descriptors. */
const readEnd = (pipe: number): number => pipe * 2
const writeEnd = (pipe: number): number => pipe * 2 + 1
/** The end that the process with two threads has, and the one of the other process. */
const nearEnd = ({ reads }: KeptPlan, pipe: number): number =>
  reads ? readEnd(pipe) : writeEnd(pipe)
const farEnd = ({ reads }: KeptPlan, pipe: number): number =>
  reads ? writeEnd(pipe) : readEnd(pipe)
/** More than one read of the other process gets from a pipe with a small ring. */
const MOST = 5000

const letterOf = (writer: number, count: number): number => writer * LETTERS + (count % LETTERS)
const lettersOf = (writer: number, from: number, length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, i) => letterOf(writer, from + i))
/** Says for all bytes who wrote them, and where they no longer count on. */
function tell({ note }: Context<KeptPlan>, bytes: Uint8Array): void {
  let from = 0
  for (let at = 1; at <= bytes.length; at++) {
    const first = bytes[from]!
    const writer = Math.floor(first / LETTERS)
    if (bytes[at] === letterOf(writer, (first % LETTERS) + at - from)) continue
    note(N.RUN, writer, first % LETTERS, at - from)
    from = at
  }
}

/** Until the descriptor stands for nothing, or the pipe behind it is over. */
function makeCalls(context: Context<KeptPlan>, calls: KeptCalls): void {
  const { plan, note } = context
  const fd = nearEnd(plan, Place.FIRST)
  let count = 0
  for (const size of plan.calls) {
    note(N.CALLS, size)
    const bytes = plan.reads ? new Uint8Array(size) : lettersOf(CALLER, count, size)
    const answer = plan.reads ? calls.read(fd, bytes) : calls.write(fd, bytes)
    note(N.ANSWERED, answer)
    if (answer <= 0) return
    if (plan.reads) tell(context, bytes.subarray(0, answer))
    count += answer
  }
}
function moveAway({ plan, note }: Context<KeptPlan>, kernel: Kernel): void {
  const [fd, other] = [nearEnd(plan, Place.FIRST), nearEnd(plan, Place.SECOND)]
  for (const { to, afterMs } of plan.moves) {
    rest(afterMs)
    if (kernel.isEnding(HELPER_SLOT)) return
    note(N.MOVES, to)
    if (to === Place.NOWHERE) kernel.close(HOME_SLOT, fd)
    else kernel.dup(HOME_SLOT, other, fd, true, false)
    note(N.MOVED, to)
  }
}
/** A thread that is told to leave does not end its call. */
function runThread(
  context: Context<KeptPlan>,
  kernel: Kernel,
  slot: number,
  run: () => void,
): void {
  const { me, plan, note } = context
  let isCutShort = false
  try {
    run()
  } catch (error) {
    if (!(error instanceof ToldToLeave)) throw error
    isCutShort = true
  }
  note(N.LEAVES, Number(isCutShort))
  kernel.end(slot, plan.exits[me] ? 0 : THREAD_OVER)
  note(N.LEFT)
}

function writeTo(context: Context<KeptPlan>, calls: KeptCalls, pipe: number): void {
  const { plan, note } = context
  const bytes = lettersOf(PARTNER + pipe, 0, plan.far[pipe]!)
  note(N.WROTE, Math.max(0, calls.write(farEnd(plan, pipe), bytes)), pipe)
}
function readFrom(context: Context<KeptPlan>, calls: KeptCalls, pipe: number): void {
  const into = new Uint8Array(MOST)
  for (;;) {
    const got = calls.read(farEnd(context.plan, pipe), into)
    context.note(N.GOT, got, pipe)
    if (got <= 0) return
    tell(context, into.subarray(0, got))
  }
}
function runFarSide(context: Context<KeptPlan>, kernel: Kernel, calls: KeptCalls): void {
  const { plan, note } = context
  rest(plan.farAfterMs)
  for (let pipe = 0; pipe < PIPES; pipe++) {
    if (plan.reads) writeTo(context, calls, pipe)
    else readFrom(context, calls, pipe)
    note(N.CLOSES, pipe)
    kernel.close(PARTNER_SLOT, farEnd(plan, pipe))
  }
  kernel.end(PARTNER_SLOT, 0)
}

const { PIPE_BASE, I } = K
const wordOf = (pipe: number, field: number): number => PIPE_BASE + pipe * I.WORDS + field
const PLACES: ReadonlyMap<number, readonly [what: Saw, pipe: number]> = new Map([
  [wordOf(Place.FIRST, I.Head), [Saw.IN, Place.FIRST]],
  [wordOf(Place.FIRST, I.Tail), [Saw.OUT, Place.FIRST]],
  [wordOf(Place.SECOND, I.Head), [Saw.IN, Place.SECOND]],
  [wordOf(Place.SECOND, I.Tail), [Saw.OUT, Place.SECOND]],
])
const KEPT = K.PROC_BASE + HOME_SLOT * P.WORDS + P.Uses
class KeptWatch extends CallWatch {
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const place = PLACES.get(address)
    if (place) this.watching.note(place[0], place[1], (now - old) | 0)
    if (address === KEPT && now !== 0) this.watching.note(Saw.KEEPS)
  }
}

/** The Worker of the second thread takes it as any Worker takes a job. */
function startHelper(kernel: Kernel, memory: SharedArrayBuffer): void {
  const number = kernel.spawnThread(HOME_SLOT, 0, 0)
  const { kernel: own } = tablesFor(memory, HELPER)
  own.begin()
  own.addModule(0, Job.Thread)
  own.setIdle(false)
  const slot = own.nextJob()
  if (slot !== HELPER_SLOT || kernel.threadOf(HOME_SLOT, number) !== slot)
    throw new Error(`the second thread has row ${slot}`)
  own.finishJob(slot)
}

export const subject: Subject<KeptPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], plan) {
    formatTables(memory!)
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const shell = kernel.createHost(PAGES_WORKER)
    // So each pipe keeps its small ring, and is full or empty often.
    kernel.reserve(shell, AT.blocks * BLOCK_BYTES)
    for (let pipe = 0; pipe < PIPES; pipe++) kernel.pipe(shell, false)
    for (const actor of [CALLER, PARTNER]) {
      const slot = kernel.fork(shell)
      kernel.setProc(slot, P.Worker, actor)
      const other = actor === CALLER ? farEnd : nearEnd
      for (let pipe = 0; pipe < PIPES; pipe++) kernel.close(slot, other(plan, pipe))
    }
    for (let fd = 0; fd < PIPES * 2; fd++) kernel.close(shell, fd)
    startHelper(kernel, memory!)
  },
  act(context) {
    const { me, memories, wasm } = context
    const { kernel } = tablesFor(memories[0]!, me)
    if (wasm) useRust(kernel, wasm)
    if (me === HELPER) {
      runThread(context, kernel, HELPER_SLOT, () => moveAway(context, kernel))
      return void kernel.setIdle(true)
    }
    const slot = me === CALLER ? HOME_SLOT : PARTNER_SLOT
    const calls = keptCallsFor(kernel, slot, wasm !== undefined)
    if (me === PARTNER) return runFarSide(context, kernel, calls)
    runThread(context, kernel, slot, () => makeCalls(context, calls))
  },
  watch: (watching) => new KeptWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { words } = tablesFor(memory!, PAGE_OWNER).kernel
    const left = {
      pipes: usedRows(words, PIPE_BASE, AT.pipes, I.WORDS, I.State),
      files: usedRows(words, K.FILE_BASE, K.MAX_FILES, K.F.WORDS, K.F.Kind),
    }
    check(rules, notes, plan, memory!, left)
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
