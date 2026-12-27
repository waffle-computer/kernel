/**
 * Processes at one pipe, and the page, which ends the process of the one whose Worker has ended. Each has a Worker of its own, and
 * calls the kernel's tables as the imports of a program do.
 */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import {
  BLOCK_BYTES,
  Errno,
  type Kernel,
  KernelRows as K,
  NONE,
  PAGE_OWNER,
  WOULD_BLOCK,
} from "../../../kernel/core.ts"
import { NOBODY } from "../../lock/owners.ts"
import { rest } from "../../lock/rest.ts"
import { Seen } from "../../lock/watch.ts"
import { useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { LETTERS } from "../runs.ts"
import { beginsProgram, setWorkerOf, sceneOf } from "../scene.ts"
import {
  AT,
  formatTables,
  PAGES_WORKER,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
  usedRows,
} from "../tables.ts"
import { pageReadFor, PIPE, type PipeCalls, pipeCallsFor, READ_FD, WRITE_FD } from "./calls.ts"
import {
  hasBegun,
  isTrying,
  letterOf,
  N,
  pageOf,
  type PipePlan,
  processesOf,
  readerOf,
  Saw,
  slotOf,
  undertakerOf,
} from "./plan.ts"
import { check } from "./rules.ts"

const ROW = K.PIPE_BASE + PIPE * K.I.WORDS
/** No writer has this letter. */
const MINE = 255
/** More than any reader can get from a pipe that works. */
const MOST_RUNS = 100
/** How long the page waits before it looks for bytes again, and whoever has heard that nothing goes now. */
const LOOK_MS = 0.5
/** Longer than any process takes. */
const LONG_MS = 1000

function stopReading({ me, note }: Context<PipePlan>, kernel: Kernel): void {
  note(N.LEAVES)
  kernel.close(slotOf(me), READ_FD)
  note(N.LEFT)
}
function write(context: Context<PipePlan>, kernel: Kernel, calls: PipeCalls): void {
  stopReading(context, kernel)
  writeAll(context, calls)
  context.note(N.CLOSES)
}
/** Until all is written, or nobody can read any more. */
function writeAll({ me, plan, note }: Context<PipePlan>, calls: PipeCalls): void {
  let count = 0
  for (const size of plan.writes[me]!) {
    const bytes = Uint8Array.from({ length: size }, (_, i) => letterOf(me, count + i))
    count += size
    if (!writeOne(note, calls, bytes)) return
  }
}
/** False when nobody can read any more. */
function writeOne(note: Context<PipePlan>["note"], calls: PipeCalls, all: Uint8Array): boolean {
  let [bytes, sent] = [all, 0]
  while (sent < bytes.length) {
    note(N.WRITES, bytes.length - sent, bytes.length)
    const wrote = calls.write(bytes, sent)
    note(N.WROTE, wrote)
    if (wrote > 0) {
      sent += wrote
      continue
    }
    calls.endWrite()
    if (wrote !== -Errno.AGAIN) return false
    // The program hears how much went in, and makes a new call for the rest.
    ;[bytes, sent] = [bytes.subarray(sent), 0]
    rest(LOOK_MS)
  }
  calls.endWrite()
  return true
}
/** Says for all bytes who wrote them, and where they no longer count on. False when they can't be what somebody wrote. */
function tell({ note }: Context<PipePlan>, bytes: Uint8Array): boolean {
  let from = 0
  let runs = 0
  for (let at = 1; at <= bytes.length && runs < MOST_RUNS; at++) {
    const [first, now] = [bytes[from]!, bytes[at]]
    const writer = Math.floor(first / LETTERS)
    if (now === letterOf(writer, (first % LETTERS) + at - from)) continue
    note(N.RUN, writer, first % LETTERS, at - from)
    from = at
    runs++
  }
  return runs < MOST_RUNS
}
function read(context: Context<PipePlan>, kernel: Kernel, calls: PipeCalls): void {
  const { me, plan, note } = context
  const slot = slotOf(me)
  note(N.CLOSES)
  kernel.close(slot, WRITE_FD)
  const into = new Uint8Array(plan.reads[me - readerOf(plan, 0)]!)
  for (let time = 0; time !== plan.leavesAfter;) {
    const count = calls.read(into)
    note(N.GOT, count)
    if (count === -Errno.AGAIN) {
      rest(LOOK_MS)
      continue
    }
    if (count <= 0) return
    if (!tell(context, into.subarray(0, count))) break
    time++
  }
  stopReading(context, kernel)
}
function borrow(context: Context<PipePlan>, kernel: Kernel): void {
  const { me, plan, note, pause } = context
  const slot = slotOf(me)
  const found = new Uint8Array(BLOCK_BYTES)
  stopReading(context, kernel)
  note(N.CLOSES)
  kernel.close(slot, WRITE_FD)
  // There is only enough once the pipe has given back its own.
  const bytes = Math.max(1, plan.free) * BLOCK_BYTES
  for (let time = 0; time < plan.borrows; time++) {
    note(N.ASKS)
    const first = kernel.reserve(slot, bytes)
    if (first === NONE) {
      note(N.REFUSED)
      continue
    }
    // A pipe that had one of them had the first.
    const own = kernel.data(first, BLOCK_BYTES).fill(MINE)
    pause()
    found.set(own)
    note(N.BORROWED, found.filter((byte) => byte !== MINE).length)
    kernel.releaseBlocks(first, bytes)
  }
}

/** The page may not sleep. So it comes back after a while when the lock is taken or the pipe is empty, whether it was called or not. */
async function readInPage(context: Context<PipePlan>): Promise<void> {
  const { me, plan, note, memories, beMainThread, wasm } = context
  beMainThread()
  const { kernel } = tablesForPage(memories[0]!)
  if (wasm) useRustInPage(kernel, wasm)
  const slot = slotOf(me)
  note(N.CLOSES)
  await kernel.whenFree(() => kernel.close(slot, WRITE_FD))
  const take = pageReadFor(kernel, slot, wasm)
  await takeAll(context, () => kernel.whenFree(() => take(plan.reads.at(-1)!)))
  note(N.LEAVES)
  await kernel.whenFree(() => kernel.close(slot, READ_FD))
  note(N.LEFT)
  await kernel.whenFree(() => kernel.end(slot, 0))
}
async function takeAll(
  context: Context<PipePlan>,
  take: () => Promise<Uint8Array | number | undefined>,
): Promise<void> {
  for (let time = 0; time !== context.plan.leavesAfter;) {
    const came = await take()
    if (came === WOULD_BLOCK) {
      await new Promise((resolve) => void setTimeout(resolve, LOOK_MS))
      continue
    }
    if (typeof came === "number") return context.note(N.GOT, came)
    context.note(N.GOT, came!.length)
    if (!tell(context, came!)) return
    time++
  }
}

async function bury(context: Context<PipePlan>, victim: number): Promise<void> {
  const { memories, note, terminate, gone, isGone, beMainThread, wasm } = context
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  if (wasm) useRustInPage(kernel, wasm)
  const proof = gone(victim)
  await Promise.race([proof, new Promise((resolve) => void setTimeout(resolve, LONG_MS))])
  if (!isGone(victim)) terminate(victim)
  await proof
  note(N.BURIES)
  await new Undertaker(kernel, files).find({ number: victim, gone: proof })
  note(N.BURIED)
}

const FIELDS: ReadonlyMap<number, Saw> = new Map([
  [ROW + K.I.Head, Saw.HEAD],
  [ROW + K.I.Tail, Saw.TAIL],
  [ROW + K.I.Block, Saw.BLOCK],
  [ROW + K.I.State, Saw.STATE],
  [ROW + K.I.Bytes, Saw.BYTES],
  [ROW + K.I.Writers, Saw.WRITERS],
])
/** The kernel names a Worker that has a block, behind the processes and the pipes. */
const FIRST_BORROWER = 1 + K.MOST_PROCS + K.MOST_PIPES
const lentTo = (owner: number): number => {
  const worker = owner - FIRST_BORROWER
  return worker >= 0 && worker < K.MAX_WORKERS ? worker : NOBODY
}
class PipeWatch extends CallWatch {
  /** Also from whoever undoes a change, with an atomic store for each word. */
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const what = FIELDS.get(address)
    if (what !== undefined) this.watching.note(what, old, now)
    if (address < K.BLOCK_BASE || address >= K.BLOCK_BASE + AT.blocks) return
    if (lentTo(old) !== lentTo(now)) this.watching.note(Saw.LOAN, lentTo(old), lentTo(now))
  }
}

export const subject: Subject<PipePlan> = {
  sizes: [TABLES_BYTES],
  /** As a shell does it: a pipe, a child for each end, and then it lets go of both. */
  setUp([memory], plan, alone) {
    formatTables(memory!)
    const scene = sceneOf(memory!, PAGES_WORKER, alone)
    const shell = scene.host()
    if (plan.free < AT.blocks) scene.reserve(shell, (AT.blocks - plan.free) * BLOCK_BYTES)
    scene.pipe(shell)
    if (plan.readersTry) scene.neverWaits(shell, READ_FD)
    if (plan.writersTry) scene.neverWaits(shell, WRITE_FD)
    for (let actor = 0; actor < processesOf(plan); actor++) {
      const isPage = plan.pageReads && actor === pageOf(plan)
      const slot = scene.fork(shell)
      setWorkerOf(memory!, slot, isPage ? PAGES_WORKER : actor)
      if (hasBegun(plan, actor)) beginsProgram(memory!, slot)
    }
    scene.close(shell, READ_FD)
    scene.close(shell, WRITE_FD)
  },
  act(context) {
    const { me, plan, memories, wasm, note } = context
    if (me === undertakerOf(plan)) return bury(context, plan.ends!)
    if (plan.pageReads && me === pageOf(plan)) return readInPage(context)
    const { kernel } = tablesFor(memories[0]!, me)
    if (wasm) {
      useRust(kernel, wasm)
      note(N.IN_RUST)
    }
    const calls = pipeCallsFor(kernel, slotOf(me), wasm !== undefined, isTrying(plan, me))
    if (me < readerOf(plan, 0)) write(context, kernel, calls)
    else if (me < readerOf(plan, plan.reads.length)) read(context, kernel, calls)
    else borrow(context, kernel)
    kernel.end(slotOf(me), 0)
  },
  watch: (watching) => new PipeWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { words } = tablesFor(memory!, PAGE_OWNER).kernel
    const left = {
      pipes: usedRows(words, K.PIPE_BASE, AT.pipes, K.I.WORDS, K.I.State),
      files: usedRows(words, K.FILE_BASE, K.MAX_FILES, K.F.WORDS, K.F.Kind),
      blocks: usedRows(words, K.BLOCK_BASE, AT.blocks, 1, 0) - (AT.blocks - plan.free),
    }
    check(rules, notes, plan, memory!, left)
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
