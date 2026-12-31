/**
 * The one open file from which a program starts. Its name is followed once. Whatever is asked afterwards is asked of the
 * file that was opened, because by then the name, or a link on the way to it, may lead to another one. The same file can be
 * compiled before anybody starts it.
 */
import { ENOMEM, ETXTBSY } from "../abi/wire.ts"
import type { WorkerFiles } from "../core/host/worker-files.ts"
import type { Files, ProgramFiles, RustCore } from "../core.ts"
import { FileType, newStat, OpenFlag, ROOT_INO, type Stat } from "../tables/files.ts"
import { keyOf, type ProgramFacts, versionOf } from "./task/program-facts.ts"
import { NO_THREAD, Unfinished } from "./task/unfinished.ts"
import type { Rounds, Task } from "./task/task.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import type { KnownPrograms } from "./known-programs.ts"
import type { Held, MemoryBudget } from "./instances/memory-budget.ts"
import { type CompiledFile, compiledOf, type Program } from "./program.ts"

/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18
/** No engine compiles a module that is longer: https://webassembly.github.io/spec/js-api/#limits */
const MOST_BYTES = 1 << 30

/** Whether a file that begins so is a program, and no script. */
export function isWasm(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  )
}

/** The bytes of a program for whoever compiles it. Nobody else has them, and they count until they are given back. */
export interface Lent extends Held {
  readonly bytes: Uint8Array<ArrayBuffer>
}

/** A program's file while it is open, wherever that is. */
export interface Contents {
  /** Which contents it had when it was opened, or when they came. */
  readonly key: string
  /** What tells them from others that this file has had. */
  readonly version: bigint
  /** The key of this file with the contents of another time. */
  keyAt(version: bigint): string
  readonly size: number
  /** Its contents are still to come. Until then the page may not know which they are, or how many bytes. */
  readonly pending?: StoredContents | undefined
  /** Answers how many bytes it has read. `BLOCK` when that has to be asked again. */
  read(into: Uint8Array, at: number): number
  /** 0, or `ETXTBSY` when somebody has written to the file since it was opened. */
  check(): number
  /** The call of the thread `slot` keeps it too, so that another Worker can read that very file. Answers 0, or why it can't be. */
  keep(slot: number): number
  close(): void
}
/** A close belongs to the start that opened the handle. Another start may have reused it. */
export interface OpenPrograms extends Pick<ProgramFiles, "now" | "read" | "keep"> {
  close(slot: number, handle: number, by: Unfinished): void
}

/** One of the store. */
export class StoredContents implements Contents {
  /** `facts` are what it was when it was opened, or when its contents came. `slot` has it open, and `by` waits for its bytes. */
  constructor(
    private readonly files: OpenPrograms,
    private readonly slot: number,
    readonly facts: ProgramFacts,
    private readonly by: Unfinished,
  ) {}
  get key(): string {
    return this.facts.key
  }
  get version(): bigint {
    return this.facts.version
  }
  get size(): number {
    return this.facts.size
  }
  get pending(): StoredContents | undefined {
    return this.facts.source ? this : undefined
  }
  keyAt(version: bigint): string {
    const { volume, ino } = this.facts
    return keyOf({ volume, ino, version })
  }
  read(into: Uint8Array, at: number): number {
    return this.files.read(this.slot, this.facts.handle, into, at, this.by)
  }
  check(): number {
    const now = this.now()
    if (typeof now === "number") return now
    return now.key === this.key ? 0 : -ETXTBSY
  }
  /** What it is by now. */
  now(): ProgramFacts | number {
    return this.files.now(this.slot, this.facts.handle)
  }
  keep(slot: number): number {
    return this.files.keep(slot, this.facts.handle)
  }
  close(): void {
    this.files.close(this.slot, this.facts.handle, this.by)
  }
}
/** Programs in files that are not in the store, such as those in a folder of the computer in Node. */
export interface ProgramsElsewhere {
  /**
   * The file to which `path` leads for the process `slot`. `look` finds what is in the store, and gets another path when this one comes
   * out of there again. What it answers is the answer when the path ends in the store.
   */
  find(slot: number, path: string, look: (path: string) => number): Contents | number
  /** The one in this row, which a call has kept, or why it can't be read. Undefined when it is one of the store. */
  kept(row: number): Contents | number | undefined
}

export class ProgramFile {
  private bytes = new Uint8Array(0)
  private held: Held | undefined
  /** Of a call that waits for room for them. */
  rounds: Rounds | undefined
  /** So many of them are there. */
  private at = 0

  constructor(
    readonly contents: Contents,
    /** The number of the adapter that the page gave it with these contents, or `NO_ADAPTER`. */
    readonly adapter: number,
    private readonly budget: MemoryBudget,
  ) {}
  get key(): string {
    return this.contents.key
  }
  get version(): bigint {
    return this.contents.version
  }
  keyAt(version: bigint): string {
    return this.contents.keyAt(version)
  }

  /**
   * All of its bytes, for a call of `waiter`. `BLOCK` while the disk brings them or others make room for them, and what is
   * there already is kept. When somebody has written to the file since it was opened they may be parts of two programs, and
   * so nobody gets them. Nor when they are still to come: whoever found the program has waited for that, so this is another
   * one by now.
   */
  readAll(waiter: Task): Uint8Array | number {
    const { contents } = this
    if (contents.pending) return -ETXTBSY
    const bytes = this.read(contents.size, waiter)
    return typeof bytes === "number" ? bytes : contents.check() || bytes
  }
  /** The same for the first `length` bytes, or for all when there are fewer, whatever they are by now. */
  read(length: number, waiter: Task): Uint8Array | number {
    const { contents } = this
    const end = Math.min(length, contents.size)
    const errno = this.makeRoom(waiter, end)
    if (errno !== 0) return errno
    for (let n = 1; n > 0 && this.at < end; this.at += n) {
      const into = this.bytes.subarray(this.at, Math.min(end, this.at + READ_BYTES))
      n = contents.read(into, this.at)
      if (n < 0) return n
    }
    return this.bytes.subarray(0, Math.min(end, this.at))
  }
  /** 0 when there is room for `length` bytes, `BLOCK` while `waiter` has to wait for that, or why there is none. */
  private makeRoom(waiter: Task, length: number): number {
    if (this.bytes.length >= length) return 0
    // A file can be as long as this and take no room anywhere, because nobody has written into it.
    if (length > MOST_BYTES) return -ENOMEM
    const held = this.budget.hold(waiter, this, length)
    if (typeof held === "number") return held
    const bytes = roomFor(length)
    if (!bytes) {
      held.back()
      return -ENOMEM
    }
    bytes.set(this.bytes.subarray(0, this.at))
    this.held?.back()
    this.bytes = bytes
    this.held = held
    return 0
  }
  /** All that `readAll` has read, without a copy. If somebody needs the bytes again, they are read again. */
  lend(): Lent {
    const { bytes, held } = this
    this.held = undefined
    this.forget()
    return { bytes, back: () => held?.back() }
  }
  /** Nobody needs them now. */
  forget(): void {
    this.held?.back()
    this.held = undefined
    this.bytes = new Uint8Array(0)
    this.at = 0
  }
  close(): void {
    this.forget()
    this.contents.close()
  }
}
/** `undefined` when the engine has no array that is so long. */
function roomFor(length: number): Uint8Array<ArrayBuffer> | undefined {
  try {
    return new Uint8Array(length)
  } catch (error) {
    if (isFailedAllocation(error)) return undefined
    throw error
  }
}

// A program that nobody has started yet

/** What a Worker has to compile it. */
export interface Compiler {
  readonly core: RustCore | undefined
  readonly files: Files | WorkerFiles
  readonly budget: MemoryBudget
  readonly programs: KnownPrograms
  /** Begins to compile it. Whoever waits for it and finds that this has failed tries again. */
  readonly load: (program: Program, lent: Lent) => void
}

/**
 * Compiles the program in a file, so that its first start need not wait for that. Answers nothing when there is none, or when it
 * can't be compiled: whoever starts it tries again, and is told.
 */
export async function compileAhead(
  compiler: Compiler,
  path: string,
): Promise<CompiledFile | undefined> {
  const { files, core } = compiler
  if (core) return compileInRust(compiler, core, path)
  if (!("open" in files)) throw new Error("missing program core")
  const handle = await files.patient(() => {
    files.actFor(0, 0)
    return files.open(ROOT_INO, path, OpenFlag.READ, 0)
  })
  if (handle < 0) return undefined
  try {
    const stat = statOf(files, handle)
    if (stat.type !== FileType.FILE || stat.aux !== 0) return undefined
    const key = keyOfStat(stat)
    return await compileOpen(compiler, {
      key,
      size: stat.size,
      read: (into, at) => files.readAt(handle, into, at),
      check: () => (keyOfStat(statOf(files, handle)) === key ? 0 : -ETXTBSY),
    })
  } finally {
    await files.patient(() => files.close(handle))
  }
}
type Ahead = Pick<Contents, "key" | "size" | "read" | "check"> & { readonly by?: Unfinished }

/** The Worker's disk row is shared with fills, so they take turns in the same queue. No process waits. */
async function compileInRust(
  compiler: Compiler,
  core: RustCore,
  path: string,
): Promise<CompiledFile | undefined> {
  const by = new Unfinished(NO_THREAD)
  let opened: ProgramFacts | undefined
  try {
    await compiler.files.patient(() => {
      const found = core.openProgram(NO_THREAD, path, by)
      if (typeof found !== "object") return found
      opened = found
      return 0
    }, by)
    if (!opened) return undefined
    return await compileOpen(compiler, aheadOf(core, opened, by))
  } finally {
    if (opened) await core.forgetAhead(opened.handle, compiler.files.lock)
  }
}
function aheadOf(core: RustCore, { handle, key, size }: ProgramFacts, by: Unfinished): Ahead {
  return {
    key,
    size,
    by,
    read: (into, at) => core.readProgram(NO_THREAD, handle, into, at, by),
    check: () => {
      const now = core.openedProgram(NO_THREAD, handle)
      return typeof now === "object" && now.key === key ? 0 : -ETXTBSY
    },
  }
}
async function compileOpen(compiler: Compiler, file: Ahead): Promise<CompiledFile | undefined> {
  const { key } = file
  if (isNew(compiler.programs.in(key))) await load(compiler, file)
  const program = compiler.programs.in(key)
  await worked(program)
  const { toRun } = program
  if (!toRun.module) return undefined
  // The page has already told every Worker of a program with a number, with its bytes. It drops those once all copies are there,
  // but it would keep the ones from here.
  return { key, compiled: { ...compiledOf(toRun), source: undefined } }
}
/** Begins to compile it, unless it is a script, somebody else has while it was read, or there is no memory for it. */
async function load(compiler: Compiler, file: Ahead): Promise<void> {
  const { files, budget } = compiler
  const { key, size } = file
  const held = budget.holdNow(size)
  if (!held) return
  let lent = false
  try {
    const bytes = await readOpen(files, file).catch(() => undefined)
    const program = compiler.programs.in(key)
    if (!bytes || !isNew(program) || !isWasm(bytes) || file.check() !== 0) return
    compiler.load(program, { bytes, back: held.back })
    lent = true
  } finally {
    if (!lent) held.back()
  }
}
/** Undefined when not all of them can be read. */
async function readOpen(
  files: Files | WorkerFiles,
  file: Ahead,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const { size, by } = file
  const bytes = new Uint8Array(size)
  let at = 0
  for (let n = 1; n > 0 && at < size; at += Math.max(0, n))
    n = await files.patient(() => file.read(bytes.subarray(at, at + READ_BYTES), at), by)
  return at === size ? bytes : undefined
}
function statOf(files: Files, handle: number): Stat {
  const stat = newStat()
  files.fstat(handle, stat)
  return stat
}
function keyOfStat(stat: Stat): string {
  const { volume, ino } = stat
  return keyOf({ volume, ino, version: versionOf(stat) })
}
/** Nobody has compiled it, or is about to. */
const isNew = ({ work, module, failure }: Program): boolean => !work && !module && !failure

/** Resolves when nothing is under way for it any more. */
export const worked = (program: Program): Promise<void> =>
  new Promise((resolve) => {
    const look = (): void => void (program.work ? setTimeout(look, 1) : resolve())
    look()
  })
