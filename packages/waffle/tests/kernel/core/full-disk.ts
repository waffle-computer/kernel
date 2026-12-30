/**
 * Programs in Workers of their own, on a disk that is slow, gets full and has room again. The disk Worker runs the loop of a real
 * page. Whoever waits for it has to go on, also while the disk stays full.
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/full-disk.ts [SEED [MILLISECONDS]]`
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { setProcessWord } from "../processes.ts"
import { positiveCount } from "./counts.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { type OpenFile, runDisk } from "../../../store/disk/disk-loop.ts"
import { newTables, type Tables } from "../../../kernel/core/tables.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { DISK_OWNER, Errno, P } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { diskSide } from "../disk-side.ts"
import { type KernelLayout, kernelLayout } from "../../../kernel/tables/memory.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { answering, FURNITURE, newTask, newWorker, tablesFor, USERS, type World } from "../world.ts"
import { coreFile } from "./files.ts"
import {
  fillAt,
  link,
  mkdir,
  open,
  parking,
  readAt,
  rename,
  rmdir,
  symlink,
  unlink,
} from "./programs.ts"
import { AREAS } from "./builds.ts"
import { chooseCore, memories } from "./version.ts"

const PROGRAMS = 3
/** Nobody may wait longer for a disk that answers after a few milliseconds. */
const FOR_EVER_MS = 10_000
const [PAGES, PROCESSES] = [256, 32]
const PAGE_BYTES = 4096
const NAMES = 40
/** All files together are longer than what memory holds, so pages leave it and have to come back. */
const [PARTS, PART] = [8, 48 * 1024]
const WORD_BYTES = 4
/** What the test tells the disk, and hears of it. */
enum Told {
  FULL,
  SLOW_MS,
  REFUSED,
  STOP,
  WORDS,
}
interface Setup {
  readonly tables: Tables
  readonly at: KernelLayout
  readonly told: Int32Array
}
interface ProgramSetup extends Setup {
  readonly worker: number
  readonly task: { readonly slot: number; readonly pid: number }
  readonly seed: number
}
interface Report {
  readonly calls: number
  readonly parks: number
  readonly full: number
  readonly longest: number
  readonly stuck?: string
}
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * below)
  }
}
const nobody = new Int32Array(new SharedArrayBuffer(WORD_BYTES))

/** It takes its time, and also the browser does before it says that the file is still there. */
class SlowFile extends MemoryFile implements OpenFile {
  readonly isLost = false
  constructor(private readonly told: Int32Array) {
    super()
  }
  private take(): void {
    const ms = Atomics.load(this.told, Told.SLOW_MS)
    if (ms > 0) Atomics.wait(nobody, 0, 0, ms)
  }
  override write(from: Uint8Array, place: { at: number }): number {
    this.isDiskFull = Atomics.load(this.told, Told.FULL) !== 0
    if (this.isDiskFull) Atomics.add(this.told, Told.REFUSED, 1)
    this.take()
    return super.write(from, place)
  }
  async isSiteKept(): Promise<boolean> {
    return true
  }
  async isCurrent(): Promise<boolean> {
    await Bun.sleep(Atomics.load(this.told, Told.SLOW_MS))
    return true
  }
  async reopen(): Promise<boolean> {
    return true
  }
}
async function serve({ tables, at, told }: Setup): Promise<void> {
  const memory = tables.tables.buffer as unknown as SharedArrayBuffer
  const file = new SlowFile(told)
  const owner = DISK_OWNER + 1
  await chooseCore(process.env.LAB_CORE, coreFile)
  memories.set(memory, tables)
  const side = diskSide(memory, at)
  const disk = side.wakes(openVolume(memory, at, owner, file, undefined, undefined, side.make))
  disk.loader.names(ROOT_INO)
  disk.commit()
  postMessage("mounted")
  const w = new Int32Array(memory, at.base * WORD_BYTES)
  const nothing = async (): Promise<void> => {}
  await runDisk({ w, at, owner, disk, file, takeLock: nothing, giveLockBack: nothing })
}

class Stuck extends Error {}
/** Random calls of one program until the test is over. */
class Program {
  private calls = 0
  private parks = 0
  private full = 0
  private longest = 0
  private readonly h: Hand
  private readonly below: (below: number) => number
  constructor(
    private readonly world: World,
    { task, seed }: ProgramSetup,
    private readonly told: Int32Array,
  ) {
    const own = makeTask(task.slot, task.pid)
    world.seat.proc = own
    this.h = { world, task: own } as unknown as Hand
    this.below = numbers(seed * 100 + task.slot)
    parking.park = () => this.park(own)
  }
  private park({ slot }: Task): void {
    const { kernel } = this.world
    this.parks++
    const began = performance.now()
    for (;;) {
      const bell = kernel.workerWake
      if (kernel.proc(slot, P.Wake) !== kernel.parkedAt) break
      const left = FOR_EVER_MS - (performance.now() - began)
      if (left <= 0) throw new Stuck(`nobody wakes ${slot}`)
      Atomics.wait(kernel.words, kernel.workerWakeAt, bell, left)
    }
    this.longest = Math.max(this.longest, performance.now() - began)
  }
  private name(): string {
    return `/open/n${this.below(NAMES)}`
  }
  private place(): number {
    return this.below(PARTS) * PART
  }
  private writes(): number {
    const { h, world } = this
    const fd = open(h, this.name(), Open.CREAT)
    if (fd < 0) return fd
    const said = fillAt(h, fd, this.place(), (1 + this.below(12)) * PAGE_BYTES)
    readAt(h, fd, this.place(), 5 * PAGE_BYTES)
    world.five.close(fd)
    return said
  }
  private readonly acts: Readonly<Record<string, () => number>> = {
    mkdir: () => mkdir(this.h, this.name()),
    symlink: () => symlink(this.h, "text", this.name()),
    link: () => link(this.h, this.name(), this.name()),
    rename: () => rename(this.h, this.name(), this.name()),
    unlink: () => unlink(this.h, this.name()),
    rmdir: () => rmdir(this.h, this.name()),
    write: () => this.writes(),
    "write more": () => this.writes(),
  }
  run(): Report {
    const acts = Object.entries(this.acts)
    let doing = ""
    try {
      while (Atomics.load(this.told, Told.STOP) === 0) {
        const [name, act] = acts[this.below(acts.length)]!
        doing = name
        this.calls++
        if (Math.abs(act()) === Errno.NOSPC) this.full++
      }
      return this.report()
    } catch (error) {
      if (!(error instanceof Stuck)) throw error
      return { ...this.report(), stuck: `${doing}: ${error.message}` }
    }
  }
  private report(): Report {
    const { calls, parks, full, longest } = this
    return { calls, parks, full, longest }
  }
}

async function runProgram(setup: ProgramSetup): Promise<void> {
  const { tables, at, told, worker } = setup
  const memory = tables.tables.buffer as unknown as SharedArrayBuffer
  await chooseCore(process.env.LAB_CORE, coreFile)
  memories.set(memory, tables)
  const own = makeTask(setup.task.slot, setup.task.pid)
  const world = newWorker(memory, at, worker, [own])
  postMessage("ready")
  postMessage(new Program(world, setup, told).run())
}

function hear<T>(worker: Worker): Promise<T> {
  return new Promise((resolve, reject) => {
    worker.addEventListener("message", ({ data }) => resolve(data as T), { once: true })
    worker.addEventListener("error", (event) => reject(new Error(event.message)), { once: true })
  })
}
async function main(seed: number, ms: number): Promise<boolean> {
  await chooseCore(process.env.LAB_CORE, coreFile)
  // All Workers get the memory of Wasm, also when no module needs it.
  answering.tables = (at) => {
    const tables = newTables(at, AREAS)
    const words = tables.tables.buffer as unknown as SharedArrayBuffer
    memories.set(words, tables)
    return words
  }
  const at = kernelLayout({ pages: PAGES, processes: PROCESSES })
  const shared = tablesFor(at)
  const tables = memories.get(shared)!
  const told = new Int32Array(new SharedArrayBuffer(Told.WORDS * WORD_BYTES))
  const begin = (setup: Setup | ProgramSetup): Worker => {
    const worker = new Worker(import.meta.url)
    worker.postMessage(setup)
    return worker
  }
  const disk = begin({ tables, at, told })
  await hear(disk)
  const world = newWorker(shared, at, 0, [])
  parking.park = () => void Atomics.wait(nobody, 0, 0, 1)
  world.make(FURNITURE)
  const tasks = Array.from({ length: PROGRAMS }, () => newTask(world, USERS[0]!))
  const workers = tasks.map(({ slot, pid }, i) => {
    setProcessWord(world.kernel, slot, P.Worker, i + 1)
    return begin({ tables, at, told, worker: i + 1, task: { slot, pid }, seed })
  })
  await Promise.all(workers.map((worker) => hear(worker)))
  const reports = workers.map((worker) => hear<Report>(worker))
  const below = numbers(seed)
  const end = performance.now() + ms
  let turns = 0
  while (performance.now() < end) {
    await Bun.sleep(5 + below(60))
    if (below(2) === 0) {
      turns++
      Atomics.xor(told, Told.FULL, 1)
    } else Atomics.store(told, Told.SLOW_MS, below(3) * below(8))
  }
  Atomics.store(told, Told.STOP, 1)
  const all = await Promise.all(reports)
  const w = new Int32Array(shared, at.base * WORD_BYTES)
  console.log(
    `${process.env.LAB_CORE} seed ${seed}: full or not ${turns} times, ${told[Told.REFUSED]} writes refused, ${w[Head.SYNC_DONE]} answers`,
  )
  for (const report of all) console.log("  ", JSON.stringify(report))
  // One in which nobody had to wait, or no disk was full, is none.
  return all.every(({ parks, full, stuck }) => stuck === undefined && parks > 0 && full > 0)
}
if (Bun.isMainThread) {
  const seed = Number(process.argv[2] ?? 1)
  if (!Number.isSafeInteger(seed)) throw new Error("expected an integer seed")
  const ms = positiveCount(process.argv[3] ?? 4000, "duration in milliseconds")
  process.exit((await main(seed, ms)) ? 0 : 1)
}
addEventListener("message", ({ data }: MessageEvent<Setup | ProgramSetup>) => {
  void ("task" in data ? runProgram(data) : serve(data))
})
