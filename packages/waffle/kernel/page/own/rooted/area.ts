/**
 * Where new files wait for their names, and what is remembered of those that have got them. Every volume has one such
 * directory at its root, because a file can only be moved inside its volume. Only root can look into it.
 *
 * A file is whole before it gets its name, and it gets that in one change. Just before, a record says what will be. It is a
 * link that nobody follows, because a link and its text are made in one change too. So the directory tells after a crash how
 * far the page came: when a record's file still waits here, nothing has happened, and when it is gone, all has.
 */
import { inTypeScript } from "../files-in-typescript.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { ActsAs, type Files, type PageFilesInRust } from "../../../core.ts"
import { FIRST_VOLUME, MountField } from "../../../tables/store.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  Errno as StoreErrno,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { mountRow } from "../../../tables/mounts.ts"
import type { EntryVersion } from "../../types/rooted.ts"
import { ROOT } from "../files/rights.ts"
import { failure, isErrno, must, type Steps } from "../files/steps.ts"
import { byName } from "./folder.ts"
import { End, Links } from "./walk.ts"
import { walkerOf } from "./walker.ts"

const NAME = ".waffle-replace"
const Kind = { FILE: "s", RECORD: "r" } as const
/** Says that there have been more records than are here. */
const FORGOTTEN = "forgotten"
/** Only files that got their names count. */
const MOST_RECORDS = 256
const Mode = { OWN: 0o700, OTHERS: 0o077, CREATED: 0o777, REST: 0o7000 } as const
const DIRECTORY = OpenFlag.READ | OpenFlag.DIRECTORY | OpenFlag.NOFOLLOW
/** Nobody hears of a file that has no name yet. */
const NEW_FILE =
  OpenFlag.READ |
  OpenFlag.WRITE |
  OpenFlag.CREAT |
  OpenFlag.EXCL |
  OpenFlag.NOFOLLOW |
  OpenFlag.QUIET

/** What a request did, or is about to do. */
export interface Receipt {
  /** Counts the records. */
  readonly order: number
  /** Stands for all that was asked. */
  readonly request: string
  /** Its name in here, as long as it waits. */
  readonly file: string
  readonly version: EntryVersion
}
/** The name of an entry can have any character, so it comes last. */
const textOf = ({ order, request, file, version }: Receipt): string =>
  [order, request, file, version.file, version.content, version.metadata, version.entry].join("\n")
function receiptOf(text: string): Receipt | undefined {
  const [order, request, file, identity, content, metadata, ...entry] = text.split("\n")
  if (!request || !file || !identity || !content || !metadata) return undefined
  const version = { file: identity, content, metadata, entry: entry.join("\n") }
  return { order: Number(order), request, file, version }
}

const isOwn = ({ type, uid, mode }: StoreStat): boolean =>
  type === FileType.DIR && uid === ROOT && (mode & Mode.OTHERS) === 0
const anyName = (): string => crypto.randomUUID()

/** The directory at the root of a volume. */
const rootOf = (files: Pick<Files, "w">, volume: number): number =>
  volume === FIRST_VOLUME ? ROOT_INO : files.w[mountRow(volume) + MountField.ROOT]!

/** Opens the directory, which it makes when there is none. Nothing when the name belongs to somebody else. */
async function openAt(steps: Steps, root: number, name: string): Promise<number | undefined> {
  const { files } = steps
  const walk = walkerOf(files)
  const start = { row: root, ino: 0, links: Links.NONE, user: ROOT }
  const look = (): number => {
    const user = walk.to(start, name, End.ITSELF)
    return user < 0 || !walk.isThere || isOwn(walk.found) ? user : -StoreErrno.EXIST
  }
  const change = (): number =>
    walk.isThere
      ? inTypeScript(files).open(root, name, DIRECTORY, 0)
      : inTypeScript(files).mkdir(root, name, Mode.OWN)
  const inRust = (rust: PageFilesInRust): number | undefined =>
    walk.again((path, asked) =>
      walk.isThere
        ? rust.open(path, DIRECTORY, 0, byName(asked))
        : rust.mkdir(path, Mode.OWN, byName(asked)),
    )
  const handle = await steps.lookAndChange(look, change, inRust)
  if (handle === -StoreErrno.EXIST) return undefined
  return must(handle, name) || openAt(steps, root, name)
}

/** One record can remain after a failed cleanup. A refused stage still belongs to its caller. */
type Refused = { readonly id: string; readonly file: string }

export class Area {
  private readonly records = new Map<string, Receipt>()
  private last = 0
  private marked = false
  /** The ID of an expired receipt, or a refused request whose record must go before its file. */
  private cleanup: string | Refused | undefined

  /** A batch can leave several files if both the save and the subsequent unlinks fail. */
  private readonly abandoned = new Set<string>()

  get needsCleanup(): boolean {
    return this.cleanup !== undefined || this.abandoned.size > 0
  }
  get hasForgotten(): boolean {
    return this.marked || typeof this.cleanup === "string"
  }

  private constructor(
    private readonly steps: Steps,
    private readonly handle: number,
    /** The row of the directory. It stays, whatever happens to the name, as long as this is open. */
    readonly row: number,
  ) {}

  static async open(steps: Steps, volume: number): Promise<Area> {
    const root = rootOf(steps.files, volume)
    // What the kernel makes up has no room for anybody's files.
    if (steps.files.isComputed(root)) throw failure(StoreErrno.NOTSUP, NAME)
    // Programs may change the root of some volumes, such as `/tmp`. None of those is there after the page.
    const handle =
      (await openAt(steps, root, NAME)) ?? (await openAt(steps, root, `${NAME}-${anyName()}`))
    const area = new Area(
      steps,
      must(handle ?? -StoreErrno.EXIST, NAME),
      steps.files.inoOf(handle!),
    )
    try {
      await area.load()
    } catch (error) {
      await area.close()
      throw error
    }
    return area
  }
  async close(): Promise<void> {
    await this.steps.step(NAME, () => this.steps.files.close(this.handle))
  }
  /** Whether it still has a name. */
  async isThere(): Promise<boolean> {
    return (await this.steps.statOpen(this.handle, NAME)).nlink > 0
  }

  /** Finds what was done before, and takes away what was begun. */
  private async load(): Promise<void> {
    const names = await this.names()
    const waiting = new Set(names.filter((name) => name.startsWith(Kind.FILE)))
    const done: [string, Receipt][] = []
    for (const name of names.filter((each) => each.startsWith(Kind.RECORD))) {
      const receipt = await this.read(name)
      if (receipt && !waiting.has(receipt.file)) done.push([name.slice(1), receipt])
      // Before its file: a record without one would say that all went well.
      else await this.remove(name)
    }
    for (const name of waiting) await this.remove(name)
    done.sort(([, one], [, other]) => one.order - other.order)
    this.marked = names.includes(FORGOTTEN)
    for (const [id, receipt] of done) {
      if (this.cleanup) await this.clean()
      this.keep(id, receipt)
    }
    // If the first expiration marker doesn't fit, the extra record proves the move until there is room.
    if (this.cleanup)
      await this.clean().catch((error) => {
        if (!isErrno(error, Errno.ENOSPC)) throw error
      })
  }
  private async names(): Promise<string[]> {
    const { files } = this.steps
    let names: string[] = []
    await this.steps.step(NAME, () => {
      names = []
      return files.readdir(this.handle, 0, (name) => names.push(name) > 0)
    })
    return names
  }
  private async read(name: string): Promise<Receipt | undefined> {
    const { row, steps } = this
    let text = ""
    const keep = <T>(target: string | T): T | 0 => {
      if (typeof target !== "string") return target
      text = target
      return 0
    }
    await steps.step(
      name,
      () => keep(inTypeScript(steps.files).readlink(row, name)),
      ROOT,
      (rust) => keep(rust.readlink(name, row)),
    )
    return receiptOf(text)
  }
  /** What waits here, or an errno. For a step of the page as root. */
  look(name: string): StoreStat | number {
    const { files } = this.steps
    const { inRust } = files
    const found = newStat()
    if (!inRust) {
      const errno = files.stat(this.row, name, false, found)
      return errno < 0 ? errno : found
    }
    const facts = inRust.look(name, { from: this.row })
    if (typeof facts !== "object") return inRust.sure(facts)
    return facts.stat ?? -StoreErrno.NOENT
  }
  /** Makes a link here, in a step of the page as root. */
  private symlink(text: string, name: string): number {
    const { files } = this.steps
    const { inRust } = files
    if (!inRust) return files.symlink(text, this.row, name)
    return inRust.sure(inRust.symlink(text, name, { acts: ActsAs.Itself, from: this.row }))
  }

  // New files

  async createFile(mode: number): Promise<{ readonly name: string; readonly handle: number }> {
    const { row, steps } = this
    const { files } = steps
    const name = Kind.FILE + anyName()
    const handle = await steps.step(
      name,
      () => inTypeScript(files).open(row, name, NEW_FILE, mode & Mode.CREATED),
      ROOT,
      (rust, acts) => rust.open(name, NEW_FILE, mode, { acts, from: row }),
    )
    // Rust gives a new file all of them.
    const isBare = (mode & Mode.REST) !== 0 && !files.inRust
    try {
      if (isBare) await steps.step(name, () => inTypeScript(files).chmodOpen(handle, mode))
    } catch (error) {
      // What went wrong first is what the caller hears of.
      await steps.attempt(() => files.close(handle))
      await steps.attempt(() => inTypeScript(files).unlink(row, name))
      throw error
    }
    return { name, handle }
  }
  async createLink(target: string): Promise<string> {
    const name = Kind.FILE + anyName()
    await this.steps.step(target, () => this.symlink(target, name))
    return name
  }
  /** Nothing happens when it is not here any more. */
  private async remove(name: string): Promise<void> {
    const errno = await this.steps.attempt(
      () => inTypeScript(this.steps.files).unlink(this.row, name),
      ROOT,
      (rust, acts) => rust.unlink(name, { acts, from: this.row }),
    )
    if (errno !== -StoreErrno.NOENT) must(errno, name)
  }

  // Records, by what stands for their operation

  get(id: string): Receipt | undefined {
    return this.records.get(id)
  }
  /** Only one replacement in this volume can be between its record and its move. */
  newReceipt(request: string, file: string): Omit<Receipt, "version"> {
    return { order: this.last + 1, request, file }
  }
  /** Inside a hold of the lock, as root. */
  write(id: string, receipt: Receipt): number {
    return this.symlink(textOf(receipt), Kind.RECORD + id)
  }
  /** Nothing has come of it. */
  async takeBack(id: string): Promise<void> {
    await this.remove(Kind.RECORD + id)
  }
  /** The move commits the answer, even if removing the oldest record has to wait. */
  keep(id: string, receipt: Receipt): void {
    this.last = receipt.order
    this.records.set(id, receipt)
    if (this.records.size <= MOST_RECORDS) return
    const [oldest] = this.records.keys()
    this.records.delete(oldest!)
    this.cleanup = oldest
  }
  refuse(id: string, file: string): void {
    this.cleanup = { id, file }
  }
  /** An abandoned file may still be the evidence that its move failed. */
  async release(file: string): Promise<void> {
    const pending = this.cleanup
    if (typeof pending === "object" && pending.file === file) {
      this.abandoned.add(file)
      return
    }
    try {
      await this.remove(file)
    } catch (error) {
      this.abandoned.add(file)
      throw error
    }
  }
  /** Finish this before admitting another record. A crash before the unlink must still report expiration. */
  async clean(): Promise<void> {
    const pending = this.cleanup
    if (typeof pending === "string") {
      if (!this.marked) await this.steps.step(FORGOTTEN, () => this.symlink(FORGOTTEN, FORGOTTEN))
      this.marked = true
      await this.remove(Kind.RECORD + pending)
    } else if (pending) await this.takeBack(pending.id)
    this.cleanup = undefined
    for (const file of this.abandoned) {
      await this.remove(file)
      this.abandoned.delete(file)
    }
  }
}
