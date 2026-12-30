/**
 * A thread is in the middle of a call on a file of which only the disk has the page, and another thread puts something else at its
 * descriptor. The call may answer for the first file or for the other one, as on Linux. It may not take a sound table for a broken
 * one, which would end everybody. The builds with pauses are stopped at every moment when the lock is free. The build that pages get
 * never stops between two locks, so a real second thread changes the descriptor there again and again. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/swapped.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Device } from "../../../kernel/abi/file-calls.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import type { Tables } from "../../../kernel/core/tables.ts"
import { G, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { copyOf, restore, tablesOf } from "../compared-tables.ts"
import { answering, newWorker, OTHER, stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { atEachStep } from "./between.ts"
import { coreNamed } from "./builds.ts"
import { ColdFile } from "./cold-file.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { Asleep, BUFFER, OUT, Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore, memories } from "./version.ts"

const [FILE, LINK, ZERO] = ["/open/cold", "/open/link", "/dev/zero"]
/** Less than a page, so each of the calls needs what the disk has of it. */
const SIZE = 1000
const LONGER = 2000
const BYTES = 100
const [OLD, NEW] = [7, 9]
/** A call that is still not over after so many waits hears nothing any more. */
const MOST_WAITS = 5
/** The first program of the hand. */
const OWNER = 0

type Call = (p: Program, fd: number) => number | undefined
/** Any number of them leave the file as long as it is. */
const SAME_SIZE: Readonly<Record<string, Call>> = {
  read: (p, fd) => p.read(fd),
  pread: (p, fd) => p.readAt(fd, 0),
  write: (p, fd) => p.write(fd),
  pwrite: (p, fd) => p.writeAt(fd, 0),
}
const CALLS = { ...SAME_SIZE, ftruncate: (p: Program, fd: number) => p.resize(fd, LONGER) }
/** What the other thread puts at the descriptor. */
const OTHERS: Readonly<Record<string, (h: Hand) => number>> = {
  "the same file again": (h) => h.open(FILE, { write: true }),
  "a link, by its name only": (h) => h.open(LINK, { nofollow: true, flags: Open.PATH }),
  "a FIFO, by its name only": (h) => h.open(FIFO, { flags: Open.PATH }),
  "a directory, by its name only": (h) => h.open("/open", { flags: Open.PATH }),
  "the same file, by its name only": (h) => h.open(FILE, { flags: Open.PATH }),
  "a directory": (h) => h.open("/open"),
  "a device": (h) => h.open(ZERO, { write: true }),
  "a file of /proc": (h) => h.open("/proc/self/comm"),
  "the end of a pipe": (h) => {
    const p = new Program(h)
    p.pipe()
    return p.view.getUint32(OUT + WORD_BYTES, true)
  },
}

/** Two threads of a process that has the file open, twice at one position, and something else beside it. */
class Scene {
  readonly h = new Hand(true)
  readonly own: number
  /** Its file stays open here when the other thread has closed `own`. */
  readonly kept: number
  readonly other: number
  readonly helper: Task
  private readonly cold: ColdFile
  constructor(openOther: (h: Hand) => number) {
    const { h } = this
    const { root, by } = h.world
    makeFifo(h.world)
    h.addProc()
    root.put(FILE, new Uint8Array(SIZE).fill(OLD), 0o666)
    root.symlink(FILE, LINK)
    root.device(ZERO, Device.ZERO)
    this.own = h.open(FILE, { write: true })
    this.kept = by.dup(h.task, this.own, 0, false, false)
    this.other = openOther(h)
    for (const fd of [this.own, this.kept, this.other]) if (fd < 0) throw new Error(`open: ${fd}`)
    this.helper = secondThread(h)
    this.cold = new ColdFile(h, FILE)
  }
  /** What the call says, and a read also what it brings. The disk answers when it waits. */
  answerOf(call: Call, fd: number): string {
    const { h, cold } = this
    const p = new Program(h)
    p.fill(NEW, BYTES)
    p.list([BUFFER, BYTES])
    let waits = 0
    p.onPark = () => {
      if (++waits > MOST_WAITS) throw new Asleep("nobody answers")
      if (cold.isAsked) cold.answer()
    }
    const errno = call(p, fd)
    return `errno ${errno}, ${p.moved} bytes, the first is ${p.bytes[BUFFER]}`
  }
  /** What the call says of the first file and of the other one, when nobody changes the descriptor. */
  answersFor(call: Call): readonly [string, string] {
    const live = tablesOf(this.h.world)
    const start = copyOf(live)
    const ofOwn = this.answerOf(call, this.own)
    if (!this.cold.isBack) throw new Error("nobody has asked the disk for the page")
    restore(live, start)
    const ofOther = this.answerOf(call, this.other)
    restore(live, start)
    return [ofOwn, ofOther]
  }
  /** The file starts from its first byte again, and only the disk has it. */
  again(): void {
    const { h, kept, cold } = this
    h.world.by.seek(h.task, kept, 0, Whence.SET)
    cold.leave()
  }
}

/** How a call ends when it stops everybody: with the place that says it. */
function outcome({ h }: Scene, make: () => string): string {
  try {
    return make()
  } catch (error) {
    return `place ${h.world.words[G.Broken]}, ${error}`
  }
}
function swapAtEachStep(f: Findings, name: string, call: Call, what: string): void {
  const scene = new Scene(OTHERS[what]!)
  const { h, own, other, helper } = scene
  const right = scene.answersFor(call)
  const seen = new Map<string, number>()
  let isSwapped = false
  const swap = ({ world: { by } }: Hand): void => {
    isSwapped = by.dup(helper, other, own, true, false) === own
  }
  const steps = atEachStep(name, h, OWNER, swap, (step) => {
    isSwapped = false
    const answer = outcome(scene, () => scene.answerOf(call, own))
    if (!right.includes(answer)) f.wrong.push(`${what} at step ${step}: ${answer}`)
    if (isSwapped) seen.set(answer, (seen.get(answer) ?? 0) + 1)
  })
  f.isWhole(h)
  for (const answer of right)
    f.isTrue(`${steps}, and with ${what} none of them: ${answer}`, seen.has(answer))
}

// The thread that changes the descriptor

interface Setup {
  readonly tables: Tables
  readonly at: KernelLayout
  readonly task: Pick<Task, "slot" | "pid" | "home" | "thread">
  /** These two take turns at the descriptor `own`. */
  readonly takeTurns: readonly number[]
  readonly own: number
  /** One word that is no longer 0 when the thread has to stop. */
  readonly stop: Int32Array
}
async function changeDescriptor({
  tables,
  at,
  task,
  takeTurns,
  own,
  stop,
}: Setup): Promise<void> {
  const memory = tables.tables.buffer as unknown as SharedArrayBuffer
  await chooseCore(process.env.LAB_CORE, coreFile)
  memories.set(memory, tables)
  const helper = makeTask(task.slot, task.pid, task.home, task.thread)
  const { by } = newWorker(memory, at, OTHER, [helper])
  postMessage("ready")
  while (Atomics.load(stop, 0) === 0)
    for (const fd of takeTurns) by.dup(helper, fd, own, true, false)
  postMessage("over")
}
const hear = (worker: Worker): Promise<unknown> =>
  new Promise((resolve, reject) => {
    worker.addEventListener("message", ({ data }) => resolve(data), { once: true })
    worker.addEventListener("error", ({ message }) => reject(new Error(message)), { once: true })
  })
/** Both answers have to come so often. */
const OFTEN = 200
async function besideThread(f: Findings, call: Call): Promise<void> {
  const scene = new Scene(OTHERS["a link, by its name only"]!)
  const { h, own, kept, other, helper } = scene
  const { kernel, at } = h.world
  const { slot, pid, home, thread } = helper
  const right = scene.answersFor(call)
  const seen = new Map(right.map((answer) => [answer, 0]))
  const stop = new Int32Array(new SharedArrayBuffer(WORD_BYTES))
  const setup: Setup = {
    tables: memories.get(kernel.memory)!,
    at,
    task: { slot, pid, home, thread },
    takeTurns: [other, kept],
    own,
    stop,
  }
  const worker = new Worker(import.meta.url)
  worker.postMessage(setup)
  await hear(worker)
  let wrong: string | undefined
  while (!wrong && Array.from(seen.values()).some((times) => times < OFTEN)) {
    scene.again()
    const answer = outcome(scene, () => scene.answerOf(call, own))
    if (seen.has(answer)) seen.set(answer, seen.get(answer)! + 1)
    else wrong = answer
  }
  const isOver = hear(worker)
  Atomics.store(stop, 0, 1)
  if (wrong) f.wrong.push(`${wrong} after ${Array.from(seen.values()).join(" and ")} right answers`)
  else await isOver
  await worker.terminate()
  if (!wrong) f.isWhole(h)
}

async function main(): Promise<never> {
  stopClock()
  await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
  const cases: Record<string, Cases[string]> = {}
  const { isStepped } = answering
  for (const [name, call] of Object.entries(isStepped ? CALLS : {}))
    cases[`${name}, stopped at every step`] = (f) => {
      for (const what of Object.keys(OTHERS)) swapAtEachStep(f, name, call, what)
    }
  for (const [name, call] of Object.entries(isStepped ? {} : SAME_SIZE))
    cases[`${name} beside a thread`] = (f) => besideThread(f, call)
  return runCases(cases, () => false)
}
if (Bun.isMainThread) await main()
addEventListener("message", ({ data }: MessageEvent<Setup>) => void changeDescriptor(data))
