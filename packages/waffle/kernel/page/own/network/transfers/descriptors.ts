/**
 * Files, memfds and pipe ends of the process that has the page's sockets. A message names descriptors of whoever sends it, so all
 * that a service sends or gets is open there. Only the core in Rust passes files, so nothing here has another way.
 *
 * Each call asks first whether that process is still there. After its end another one may have its row, and the same numbers
 * are its files then.
 */
import { BLOCK } from "../../../../abi/calls.ts"
import { Sub } from "../../../../abi/poll-wire.ts"
import type { PageInRust } from "../../../../core.ts"
import type { PageOwner } from "../../../../core/page-in-rust.ts"
import { OUTSIDE, Errno as StoreErrno, type Stat as StoreStat } from "../../../../tables/files.ts"
import { Kind } from "../../../../tables/kinds.ts"
import {
  Access,
  Errno,
  F,
  FILE_ACCESS,
  FILE_PATH_ONLY,
  FileKind,
  P,
  PROC_BASE,
  ProcState,
} from "../../../../tables/layout.ts"
import { FilesInRust } from "../../../../core/files-in-rust.ts"
import type { PipesInRust } from "../../../../core/pipes-in-rust.ts"
import { required } from "../../../../core/starting-in-rust.ts"
import type { Directories } from "../../directories.ts"
import { KernelError } from "../../../../tables/kernel-error.ts"
import type { Notices } from "../../notices.ts"
import { rowOf, type SocketPlace } from "../socket-file.ts"
import { bringContents, type ContentsWorld } from "./contents.ts"
import { canceled } from "./errors.ts"
import { openReadable } from "./open-file.ts"

/** The page's reads at a place, see `FileVisits`. The position that a program shares stays where it is. */
export interface Visits {
  /**
   * Shows `copy` bytes from `offset` on, once, or never when there are none. They can be fewer than `length`. Answers how long the file
   * is, or a negative errno, and rejects with the signal's reason.
   */
  visit(
    file: { readonly slot: number; readonly fd: number },
    offset: number,
    length: number,
    signal: AbortSignal,
    copy: (bytes: Uint8Array) => void,
  ): Promise<number>
}
export interface TransferWorld extends ContentsWorld {
  readonly core: PageInRust
  readonly kernel: PageOwner
  readonly visits: Visits
  readonly notices: Notices
  readonly directories: () => Promise<Directories>
  /** The process that has the page's sockets, see `Outside.slot`. */
  readonly slot: number
}
/** What an open descriptor is, as far as a service has to know. */
export interface Nature {
  readonly isPipe: boolean
  readonly isSocket: boolean
  readonly isRegular: boolean
  readonly isReadable: boolean
  readonly isWritable: boolean
}
const PIPES: ReadonlySet<number> = new Set([FileKind.PipeRead, FileKind.PipeWrite, Kind.FIFO])
const REGULAR: ReadonlySet<number> = new Set([FileKind.Regular, FileKind.Image])
/** One visit takes no more. */
const MOST_BYTES = 256 * 1024
type IsOver = () => boolean
const never: IsOver = () => false

export class Descriptors {
  private readonly pipes: PipesInRust
  private readonly pid: number
  private readonly wakeAt: number
  private leave: (() => void) | undefined
  private waiting: (() => void)[] = []
  /** How often `goOn` was called. */
  private wakes = 0

  constructor(private readonly world: TransferWorld) {
    const { core, kernel, slot } = world
    this.pipes = core.pipesOf(slot)
    this.pid = kernel.proc(slot, P.Pid)
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
  }
  /** Nobody waits for a pipe any more. What is open can still be closed. */
  stop(): void {
    this.leave?.()
    this.leave = undefined
  }
  private get isThere(): boolean {
    const { kernel, slot } = this.world
    return kernel.proc(slot, P.Pid) === this.pid && kernel.proc(slot, P.State) === ProcState.Running
  }

  /** Nothing when it isn't open. It stays what it is until somebody closes it. */
  natureOf(fd: number): Nature | undefined {
    const { kernel, slot } = this.world
    const file = this.isThere ? kernel.file(slot, fd) : -1
    if (file < 0) return undefined
    const kind = kernel.fileWord(file, F.Kind)
    const flags = kernel.fileWord(file, F.Flags)
    const access = flags & FILE_PATH_ONLY ? 0 : flags >> FILE_ACCESS
    return {
      isPipe: PIPES.has(kind),
      isSocket: kind === Kind.SOCKET,
      isRegular: REGULAR.has(kind),
      isReadable: (access & Access.Read) !== 0,
      isWritable: (access & Access.Write) !== 0,
    }
  }

  /** Opens a regular file to read it, as far as the user of the service may. Whoever gets the descriptor finds its contents there. */
  async openFile(place: SocketPlace, signal: AbortSignal): Promise<number> {
    const { core, slot } = this.world
    const directories = await this.world.directories()
    // Only for this call. It would keep a note of the file as long as it lives, and the descriptor is enough.
    const opener = new FilesInRust(core, slot)
    const handle = await this.onFiles("open a file for a service", () => {
      signal.throwIfAborted()
      return openReadable(opener, rowOf(directories, place), place)
    })
    const { fd } = opener.descriptorOf(handle)!
    try {
      await this.mustHaveContents(fd, signal)
      return fd
    } catch (error) {
      await this.close(fd)
      throw error
    }
  }
  /** It looks at the descriptor each time. By now the path can be another file's. */
  private async mustHaveContents(fd: number, signal: AbortSignal): Promise<void> {
    for (;;) {
      const stat = await this.statOf(fd, signal)
      if (stat.aux === 0) return
      await bringContents(this.world, stat, signal)
    }
  }
  private async statOf(fd: number, signal: AbortSignal): Promise<StoreStat> {
    const { core, slot } = this.world
    let stat: StoreStat | undefined
    await this.onFiles("look at a file", () => {
      signal.throwIfAborted()
      const facts = core.lookAtOpen(slot, fd)
      if (typeof facts !== "object") return core.sure(facts)
      ;({ stat } = facts)
      return 0
    })
    if (!stat) throw refused(-StoreErrno.NOENT, "look at a file")
    return stat
  }
  /** Sealed and only to read. */
  createMemfd(bytes: Uint8Array, name: Uint8Array): Promise<number> {
    const { core, slot } = this.world
    const maker = new FilesInRust(core, slot)
    return maker
      .createMemfd(bytes, name, (work) => this.steps(work))
      .then((fd) => must(fd, "make a file in memory"))
  }
  /** The end to read from and the one to write to. */
  async createPipe(): Promise<readonly [number, number]> {
    const { core, slot } = this.world
    const pairs = await this.call(() =>
      required(core, "make a pipe", (rust) => rust.pipes(slot, 1)),
    )
    if (typeof pairs === "number") throw refused(pairs, "make a pipe")
    const [reads, writes] = pairs[0]!
    return [reads, writes]
  }
  /** Settled when it is closed, or when nobody has to do it any more. */
  async close(fd: number): Promise<void> {
    const { core, kernel, slot } = this.world
    const close = (): boolean => {
      if (this.isThere) required(core, "close a file", (rust) => rust.close(slot, fd))
      return true
    }
    await kernel.whenFree(close, undefined, this.patience())
  }

  /**
   * From this place on, and less than was asked for only at the end of the file. An installed program that its sender has not read yet
   * is no ordinary open file, and only a visit can read it.
   */
  async readAt(
    fd: number,
    offset: number,
    length: number,
    signal: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const { slot, visits } = this.world
    await this.mustHaveContents(fd, signal)
    const into = new Uint8Array(length)
    let done = 0
    const copy = (bytes: Uint8Array): void => {
      into.set(bytes, done)
      done += bytes.length
    }
    // A visit that finds nothing more is at the end of the file.
    for (let before = -1; done < length && done > before;) {
      before = done
      const most = Math.min(length - done, MOST_BYTES)
      must(await visits.visit({ slot, fd }, offset + done, most, signal, copy), "read a file")
    }
    return done < length ? into.slice(0, done) : into
  }
  /** What is there, as soon as there is something. No bytes when nobody can write any more. */
  async readPipe(fd: number, most: number, isOver: IsOver): Promise<Uint8Array<ArrayBuffer>> {
    const { core } = this.world
    const read = (): Uint8Array<ArrayBuffer> | number =>
      required(core, "read a pipe", () => this.pipes.read(fd, most))
    const came = await this.until(fd, Sub.FD_READ, isOver, read)
    if (typeof came !== "number") return came
    must(came, "read a pipe")
    return new Uint8Array(0)
  }
  /** As much as there is room for, as soon as there is some. */
  async writePipe(fd: number, bytes: Uint8Array, isOver: IsOver): Promise<number> {
    const { core } = this.world
    const write = (): number => required(core, "write a pipe", () => this.pipes.write(fd, bytes))
    return must(await this.until(fd, Sub.FD_WRITE, isOver, write), "write a pipe")
  }

  // Waiting. The page may not sleep, so it waits for the lock, the disk and the other side in its own way.

  private patience(): IsOver {
    const { files } = this.world
    const isTooLate = files.lastCalls.waiting(files.w)
    return () => isTooLate(false)
  }
  private asItself<T>(work: () => T): T {
    if (!this.isThere) throw canceled("The page's sockets are gone")
    return work()
  }
  private steps(work: () => number): Promise<number> {
    return this.world.files.patient(() => this.asItself(work))
  }
  private async onFiles(what: string, work: () => number): Promise<number> {
    return must(await this.steps(work), what)
  }
  /** A call that waits for nothing but the lock. */
  private async call<T>(work: () => T, isOver = never): Promise<T> {
    const isTooLate = this.patience()
    const once = (): { readonly answer: T } => {
      // In the same step as the call, so what has moved bytes is never cancelled.
      if (isOver()) throw canceled("The operation was cancelled")
      return { answer: this.asItself(work) }
    }
    const done = await this.world.kernel.whenFree(once, undefined, () => isOver() || isTooLate())
    if (!done) throw canceled("The operation was cancelled")
    return done.answer
  }
  /** The same for one that also waits for the other side of a pipe. */
  private async until<T>(
    fd: number,
    event: Sub,
    isOver: IsOver,
    work: () => T | number,
  ): Promise<T | number> {
    const { kernel, notices } = this.world
    this.leave ??= notices.watch(this.wakeAt, () => this.goOn())
    for (;;) {
      const seen = Atomics.load(kernel.words, this.wakeAt)
      const { wakes } = this
      const result = await this.call(() => this.orAsk(fd, event, work), isOver)
      if (result !== BLOCK) return result
      // Whoever has woken the process since the look may have done what this waits for.
      if (this.wakes === wakes && Atomics.load(kernel.words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  /**
   * A program can have opened its pipe with `O_NONBLOCK`, and that holds for everybody who has the same end. Nobody would wake the
   * page then, so it asks as `poll` does, and tries again when there is something by now.
   */
  private orAsk<T>(fd: number, event: Sub, work: () => T | number): T | number {
    for (;;) {
      const result = work()
      if (result !== -Errno.AGAIN) return result
      if (this.poll(fd, event) === BLOCK) return BLOCK
    }
  }
  /** `BLOCK` when the process will be woken, and 0 when it need not wait. */
  private poll(fd: number, event: Sub): number {
    const { core, slot } = this.world
    const { answer, bytes, data, view } = core
    const told = data + Sub.BYTES
    bytes.fill(0, data, told)
    view.setUint8(data + ASKED_KIND, event)
    view.setUint32(data + ASKED_FD, fd, true)
    const errno = core.sure(
      core.make(slot, ({ wasi_snapshot_preview1: wasi }) =>
        wasi.poll_oneoff(data, told, 1, answer),
      ),
    )
    if (errno === BLOCK || errno === 0) return errno
    throw refused(-Math.abs(errno), "wait for a pipe")
  }
  /** Whoever waits looks again. */
  goOn(): void {
    this.wakes++
    for (const go of this.waiting.splice(0)) go()
  }
}
/** Where a question of `poll_oneoff` has its kind and its descriptor. */
const ASKED_KIND = 8
const ASKED_FD = 16

function refused(result: number, what: string): KernelError {
  // In a folder of the computer, which only programs can use.
  const errno = result === OUTSIDE ? StoreErrno.NOTSUP : -result
  return new KernelError(errno, `could not ${what}`)
}
function must(result: number, what: string): number {
  if (result < 0) throw refused(result, what)
  return result
}
