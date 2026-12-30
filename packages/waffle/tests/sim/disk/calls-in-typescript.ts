/** The kernel's core in TypeScript under the programs of a volume. It goes with that core. */
import { SharedLock } from "../../kernel/core.ts"
import { BLOCK as WAIT } from "../../../kernel/abi/calls.ts"
import { SteppedFiles } from "./stepped-files.ts"
import { Head, LOAD_NAMES, LOAD_ROOM, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import { ROOT_INO, Errno, type Stat } from "../../../kernel/tables/files.ts"
import { Waiter } from "../../../kernel/worker/task/unfinished.ts"
import {
  type Answering,
  type Calls,
  Ended,
  type ProgramCore,
  type Save,
  type Tables,
} from "./calls.ts"
import { inTypeScript } from "../../../store/disk/helpers.ts"
import { volumeLayout } from "./sizes.ts"

/** The number by which the lock knows the programs. */
const WRITER = 2
/** Where a program says which page it needs. */
const OWN_LOAD = Head.LOADS + WRITER * LoadField.WORDS
/** What `onSync` answers for a call that now waits for the disk Worker. */
const WAITING = 1

/** A page that a program waits for, or with `LOAD_NAMES` the names of a directory, or room for others with `LOAD_ROOM`. */
interface AwaitedPage {
  readonly row: number
  readonly first: number
}

class CallsInTypescript implements Calls {
  readonly renewsEmpty = false
  private readonly store: SteppedFiles
  endsAfterStep = false
  private readonly w: Int32Array
  private awaited: AwaitedPage | undefined
  /** What the disk Worker answered last to a program that waited, until that has made its call again. */
  private answer: (AwaitedPage & { readonly errno: number }) | undefined
  /** What a call answers that has to wait. */
  private toWait: number = -Errno.AGAIN

  constructor(
    { memory, at }: Tables,
    private readonly disk: Answering,
  ) {
    this.store = new SteppedFiles(memory, at, WRITER)
    this.store.afterStep = () => {
      if (this.endsAfterStep) throw new Ended()
    }
    this.w = this.store.w
    // One that has no room asks for a commit.
    this.store.onSync = () => disk.save() ?? -Errno.AGAIN
    this.store.loader = {
      load: (row, first, count) => this.load(row, first, count),
      names: (directory) => this.load(directory, LOAD_NAMES, 0),
      room: (count) => this.load(0, LOAD_ROOM, count),
    }
  }

  // ---- Waiting for the disk Worker ----

  /**
   * Ask for pages or names as a program does. While the disk Worker sleeps, it answers at once. Otherwise the call ends with
   * `AGAIN`, and has to be made again when the answer is there.
   */
  private load(row: number, first: number, count: number): number {
    const { w, answer } = this
    // There is one place to ask in, and another program waits there.
    if (this.awaited) return -Errno.AGAIN
    this.answer = undefined
    if (answer && answer.row === row && answer.first === first && answer.errno !== 0)
      return answer.errno
    w[OWN_LOAD + LoadField.INODE] = row
    w[OWN_LOAD + LoadField.FIRST] = first
    w[OWN_LOAD + LoadField.COUNT] = count
    Atomics.store(w, OWN_LOAD + LoadField.STATE, LoadState.ASKED)
    Atomics.add(w, Head.DISK_WAKE, 1)
    if (this.disk.serve()) return w[OWN_LOAD + LoadField.ERRNO]!
    this.awaited = { row, first }
    return this.toWait
  }
  get isWaiting(): boolean {
    return this.awaited !== undefined
  }
  answered(goOn: () => void): void {
    const { w, awaited } = this
    if (!awaited || Atomics.load(w, OWN_LOAD + LoadField.STATE) !== LoadState.DONE) return
    this.answer = { ...awaited, errno: w[OWN_LOAD + LoadField.ERRNO]! }
    this.awaited = undefined
    goOn()
    // By now that call has been made again. If it went another way and did not take the answer, the next one must not get it.
    this.answer = undefined
  }

  save(): Save {
    const { store } = this
    const { onSync } = store
    let ticket: number | undefined
    store.onSync = () => {
      ticket = store.askSync()
      return WAITING
    }
    try {
      const result = store.sync()
      return { ticket, result }
    } finally {
      store.onSync = onSync
    }
  }
  saved(): number {
    return 0 - this.w[Head.SYNC_ERRNO]!
  }

  // ---- Files whose contents are elsewhere ----

  install(path: string, hash: Int32Array, size: number): number {
    return this.store.imageFile(path, hash, size)
  }
  pend(path: string, hash: Int32Array, size: number): number {
    return this.store.pend(path, hash, size)
  }
  fill(handle: number, bytes: Uint8Array): number {
    const { store } = this
    const row = store.inoOf(handle)
    const source = store.sourceOf(row)
    if (!source) return 0
    // As in the kernel, the same call then goes on where it was.
    this.toWait = WAIT
    store.waiter = Waiter.OWN
    try {
      const result = store.waited(store.fillContents(row, source, bytes))
      return result === WAIT ? -Errno.AGAIN : result
    } finally {
      store.waiter = Waiter.NOBODY
      this.toWait = -Errno.AGAIN
    }
  }

  // ---- Files and names ----

  open(path: string, flags: number, mode: number): number {
    return this.store.open(ROOT_INO, path, flags, mode)
  }
  close(handle: number): number {
    return this.store.close(handle)
  }
  read(handle: number, into: Uint8Array, at: number): number {
    return this.store.read(handle, into, at)
  }
  write(handle: number, from: Uint8Array, at: number): number {
    return this.store.write(handle, from, at)
  }
  truncate(handle: number, length: number): number {
    return this.store.truncate(handle, length)
  }
  names(handle: number): string[] | number {
    const names: string[] = []
    const result = this.store.readdir(handle, 0, (name) => {
      names.push(name)
      return true
    })
    return result < 0 ? result : names
  }
  stat(path: string, into: Stat): number {
    return this.store.stat(ROOT_INO, path, false, into)
  }
  readlink(path: string): string | number {
    return this.store.readlink(ROOT_INO, path)
  }
  chmod(path: string, mode: number): number {
    return this.store.chmod(ROOT_INO, path, mode)
  }
  mkdir(path: string, mode: number): number {
    return this.store.mkdir(ROOT_INO, path, mode)
  }
  rmdir(path: string): number {
    return this.store.rmdir(ROOT_INO, path)
  }
  unlink(path: string): number {
    return this.store.unlink(ROOT_INO, path)
  }
  rename(from: string, to: string): number {
    return this.store.rename(ROOT_INO, from, ROOT_INO, to)
  }
  link(from: string, to: string): number {
    return this.store.link(ROOT_INO, from, ROOT_INO, to)
  }
  symlink(target: string, path: string): number {
    return this.store.symlink(target, ROOT_INO, path)
  }
}

/** A store operation may release the lock several times. Other programs get a turn after each release. */
let onUnlocked = (): void => {}
const { drop } = SharedLock.prototype
SharedLock.prototype.drop = function dropAndPause(): void {
  drop.call(this)
  onUnlocked()
}

/** The tables of the kernel are not there, only the volume. */
export const coreInTypescript: ProgramCore = (pages) => {
  const at = volumeLayout(pages)
  const tables = { memory: new SharedArrayBuffer(at.bytes), at }
  return {
    ...tables,
    diskParts: (pause) => {
      onUnlocked = pause
      return { make: inTypeScript, answered: () => {} }
    },
    callsWith: (disk) => new CallsInTypescript(tables, disk),
  }
}
