/**
 * The one open file from which a program starts. Its name is followed once. Whatever is asked afterwards is asked of the
 * file that was opened, because by then the name, or a link on the way to it, may lead to another one. The same file can be
 * compiled before anybody starts it.
 */
import { ENOMEM, ETXTBSY } from "../abi/wire.ts"
import {
  type CombinedCalls,
  type Files,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type StoreStat as Stat,
  Time,
} from "../core.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { nsAt } from "../../store/time.ts"
import type { KnownPrograms } from "./known-programs.ts"
import type { Held, MemoryBudget } from "./memory-budget.ts"
import { type CompiledFile, compiledOf, type Program } from "./program.ts"

/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18
/** No engine compiles a module that is longer: https://webassembly.github.io/spec/js-api/#limits */
const MOST_BYTES = 1 << 30

/**
 * Which file, and which contents of it. No two have the same, also when the contents were replaced under the same number and
 * with the same date: `cp -p` and `tar` set that, and no program can set when the contents changed.
 */
export const keyOf = (stat: Stat): string => keyWith(stat, versionOf(stat))
const versionOf = ({ times }: Stat): bigint => nsAt(times, Time.CONTENTS)
const keyWith = ({ volume, ino }: Pick<Stat, "volume" | "ino">, version: bigint): string =>
  `${volume}:${ino}:${version}`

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
  readonly pending?: Pending | undefined
  /** Answers how many bytes it has read. `BLOCK` when that has to be asked again, for the same call of `waiter`. */
  read(into: Uint8Array, at: number, waiter: number): number
  /** 0, or `ETXTBSY` when somebody has written to the file since it was opened. */
  check(): number
  /** The call of the thread `slot` keeps it too, so that another Worker can read that very file. Answers 0, or why it can't be. */
  keep(slot: number): number
  close(): void
}
/** Where the store has a file, for as long as it is open. */
export interface Pending {
  readonly handle: number
  readonly row: number
}
/** One of the store. */
export class StoredContents implements Contents {
  readonly key: string
  readonly version: bigint
  readonly size: number
  readonly pending: Pending | undefined
  private readonly file: Pick<Stat, "volume" | "ino">
  /** `stat` is what the open file was then. */
  constructor(
    private readonly calls: CombinedCalls,
    private readonly handle: number,
    stat: Stat,
  ) {
    this.file = { volume: stat.volume, ino: stat.ino }
    this.version = versionOf(stat)
    this.key = this.keyAt(this.version)
    this.size = stat.size
    this.pending = stat.aux === 0 ? undefined : { handle, row: stat.row }
  }
  keyAt(version: bigint): string {
    return keyWith(this.file, version)
  }
  read(into: Uint8Array, at: number, waiter: number): number {
    const { files } = this.calls
    files.waiter = waiter
    return files.waited(files.readAt(this.handle, into, at))
  }
  check(): number {
    const now = newStat()
    const errno = this.calls.files.fstat(this.handle, now)
    if (errno < 0) return errno
    return keyOf(now) === this.key ? 0 : -ETXTBSY
  }
  keep(slot: number): number {
    return this.calls.keepProgram(slot, this.handle)
  }
  close(): void {
    this.calls.files.close(this.handle)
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
  /** So many of them are there. */
  private at = 0

  constructor(
    readonly contents: Contents,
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
   * All of its bytes, for a call of `waiter`. `BLOCK` while the disk brings them, and what is there already is kept. When
   * somebody has written to the file since it was opened they may be parts of two programs, and so nobody gets them. Nor
   * when they are still to come: whoever found the program has waited for that, so this is another one by now.
   */
  readAll(waiter: number): Uint8Array | number {
    const { contents } = this
    if (contents.pending) return -ETXTBSY
    const bytes = this.read(contents.size, waiter)
    return typeof bytes === "number" ? bytes : contents.check() || bytes
  }
  /** The same for the first `length` bytes, or for all when there are fewer, whatever they are by now. */
  read(length: number, waiter: number): Uint8Array | number {
    const { contents } = this
    const end = Math.min(length, contents.size)
    if (!this.hasRoom(end)) return -ENOMEM
    for (let n = 1; n > 0 && this.at < end; this.at += n) {
      const into = this.bytes.subarray(this.at, Math.min(end, this.at + READ_BYTES))
      n = contents.read(into, this.at, waiter)
      if (n < 0) return n
    }
    return this.bytes.subarray(0, Math.min(end, this.at))
  }
  private hasRoom(length: number): boolean {
    if (this.bytes.length >= length) return true
    // A file can be as long as this and take no room anywhere, because nobody has written into it.
    const held = length > MOST_BYTES ? undefined : this.budget.hold(length)
    const bytes = held && roomFor(length)
    if (!bytes) {
      held?.back()
      return false
    }
    bytes.set(this.bytes.subarray(0, this.at))
    this.held?.back()
    this.bytes = bytes
    this.held = held
    return true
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
  readonly files: Files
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
  const { files } = compiler
  const handle = await files.patient(() => {
    files.actFor(0, 0)
    return files.open(ROOT_INO, path, OpenFlag.READ, 0)
  })
  if (handle < 0) return undefined
  try {
    return await compileOpen(compiler, handle)
  } finally {
    await files.patient(() => files.close(handle))
  }
}
async function compileOpen(compiler: Compiler, handle: number): Promise<CompiledFile | undefined> {
  const stat = statOf(compiler.files, handle)
  // One of the image, or its contents are still to come.
  if (stat.type !== FileType.FILE || stat.aux !== 0) return undefined
  const key = keyOf(stat)
  if (isNew(compiler.programs.in(key))) await load(compiler, handle, key, stat.size)
  const program = compiler.programs.in(key)
  await worked(program)
  const { toRun } = program
  if (!toRun.module) return undefined
  // The page has already told every Worker of a program with a number, with its bytes. It drops those once all copies are there,
  // but it would keep the ones from here.
  return { key, compiled: { ...compiledOf(toRun), source: undefined } }
}
/** Begins to compile it, unless it is a script, somebody else has while it was read, or there is no memory for it. */
async function load(compiler: Compiler, handle: number, key: string, size: number): Promise<void> {
  const { files, budget } = compiler
  const held = budget.hold(size)
  if (!held) return
  const bytes = await readOpen(files, handle, size).catch(() => undefined)
  const program = compiler.programs.in(key)
  // When somebody has written to it meanwhile, these may be parts of two programs.
  if (isNew(program) && bytes && isWasm(bytes) && keyOf(statOf(files, handle)) === key)
    return compiler.load(program, { bytes, back: held.back })
  held.back()
}
/** Undefined when not all of them can be read. */
async function readOpen(
  files: Files,
  handle: number,
  size: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const bytes = new Uint8Array(size)
  let at = 0
  for (let n = 1; n > 0 && at < size; at += Math.max(0, n))
    n = await files.patient(() => files.readAt(handle, bytes.subarray(at, at + READ_BYTES), at))
  return at === size ? bytes : undefined
}
function statOf(files: Files, handle: number): Stat {
  const stat = newStat()
  files.fstat(handle, stat)
  return stat
}
/** Nobody has compiled it, or is about to. */
const isNew = ({ work, module, failure }: Program): boolean => !work && !module && !failure

/** Resolves when nothing is under way for it any more. */
export const worked = (program: Program): Promise<void> =>
  new Promise((resolve) => {
    const look = (): void => void (program.work ? setTimeout(look, 1) : resolve())
    look()
  })
