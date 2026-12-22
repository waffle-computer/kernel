import { NodeKinds } from "../../../../core/node-kinds.js"
import { CorruptDiskError } from "../../../../vfs/diskfs/format.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import {
  MutationKind,
  ROOT_CALLER,
  type CommitReceipt,
  type InodeId,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import { AppendWatch, type Reached } from "./append-watch.js"
import { readEntries } from "./driver-tree.js"
import { nameOf, type TestVolume } from "./harness.js"
import { reasonOf } from "./image-walk.js"
import { LiveReads } from "./live-reads.js"
import type { LogicalTree } from "./logical-tree.js"
import { DiskProperty } from "./properties.js"
import { RandomDraws, ROOT_INODE, SIZES, type Choose } from "./random-draws.js"
import { RandomPublications } from "./random-publications.js"
import { RandomTrees } from "./random-trees.js"
import { mixed, pickWeighted, type Weighted } from "./weighted.js"

/** How many earlier writes to remember. */
const MOST_UNSAVED = 4

/** How many files a reader keeps while the volume is emptied. */
const MOST_PINNED = 2

/** The most programs that read beside one operation. */
const MOST_READERS = 3
/**
 * How many turns into an operation the first read may begin. Most changes take tens of turns before
 * they ask the disk, and some take hundreds.
 */
const FIRST_READS = [128, 16, 512]
/** The most turns from one read to the next. Without a pause some read is always under way. */
const MOST_PAUSE = 32

/** A mix without the two long operations at its end, for whoever does much at every request. */
export const SHORT_OPERATIONS: readonly number[] = Array.from({ length: 22 }, () => 1).concat(0, 0)

const DIRECTORY_NAMES = ["p", "q", "r"]

/** Enough to need an extent for data. */
const LARGE_BYTES = 100_000

/** What a call may refuse in a random sequence: the arguments were chosen without looking. */
const EXPECTED: ReadonlySet<number> = new Set([
  Errno.ENOENT,
  Errno.EEXIST,
  Errno.ENOTEMPTY,
  Errno.EISDIR,
  Errno.ENOTDIR,
  Errno.EINVAL,
  Errno.EPERM,
  Errno.ESTALE,
  Errno.EBADF,
  Errno.ENOSPC,
  Errno.EIO,
  Errno.EROFS,
])

interface EarlierWrite {
  readonly change: bigint
  readonly commit: Promise<CommitReceipt>
}

/** The volume to work on, and who hears of the rare states it got into. */
type Target = Pick<TestVolume, "driver" | "volume" | "disk"> & { readonly reached?: Reached }

type Action = Weighted<() => Promise<unknown>>

/**
 * Random work on one volume, drawn from `choose` alone. It uses every way to change a volume, each
 * as often as `mix` says.
 */
export class RandomOperations {
  private readonly draws: RandomDraws
  private readonly publications: RandomPublications
  private readonly trees: RandomTrees
  private readonly reads: LiveReads
  private readonly actions: readonly Action[]
  private readonly open: InodeId[] = []
  /** Why the volume refused the last operation it refused. */
  lastRefusal = ""
  /** Some earlier writes, each with the commit it went into. */
  private readonly unsaved: EarlierWrite[] = []

  constructor(
    private readonly target: Target,
    private readonly choose: Choose,
    /** What the volume already holds. */
    existing: LogicalTree = new Map(),
    mix: readonly number[] = [],
  ) {
    const { volume, disk, reached = () => {} } = target
    const watch = new AppendWatch(volume, disk, reached)
    this.draws = new RandomDraws(choose)
    this.publications = new RandomPublications(volume, this.draws, watch)
    this.trees = new RandomTrees(volume, this.draws)
    this.reads = new LiveReads(volume, disk, () => watch.noteRead())
    this.actions = mixed(this.allActions(), mix)
    for (const { kind, ino } of new Set(existing.values())) {
      if (ino === undefined || ino === ROOT_INODE) continue
      if (kind === NodeKinds.DIRECTORY) this.draws.directories.push(ino)
      if (kind === NodeKinds.FILE) this.draws.files.push(ino)
    }
  }

  /** One operation, often beside programs that read. False when the volume refused it. */
  step(): Promise<boolean> {
    const action = pickWeighted(this.actions, this.choose)
    const readers = Array.from({ length: this.choose(MOST_READERS + 1) }, () => ({
      first: this.choose(this.draws.one(FIRST_READS)),
      pause: this.choose(MOST_PAUSE),
    }))
    const files = this.draws.recentFiles()
    return this.attempt(() => this.reads.readBeside(action, files, readers))
  }

  /**
   * Fill the volume, delete everything and collect, so that the disk can take whole extents back.
   * A collection keeps what either of the last two roots names, so both have to be past the
   * deletes. With `keepsPins`, somebody goes on reading files as they were before, and the deletes
   * begin at once, also while a commit is on its way. False when the volume refused a part of it.
   */
  empty(keepsPins: boolean): Promise<boolean> {
    return this.attempt(async () => {
      const { driver, volume } = this.target
      // A small volume may have no room for it, but can still be emptied.
      if (!keepsPins) await this.attempt(() => this.addLargeFile())
      for (const inode of this.open.splice(0)) driver.releaseOpen(inode)
      await this.reads.readAllPinned()
      if (!keepsPins) this.reads.unpinAll()
      await this.publications.abortStages()
      await this.trees.unpublishAll()
      await this.unlinkAll()
      for (const mode of [0o700, 0o755]) {
        await this.apply({ kind: MutationKind.CHMOD, inode: ROOT_INODE, mode })
        await volume.sync()
      }
      await driver.collectGarbage()
      if (keepsPins) await this.reuseFreedRoom()
    })
  }

  /** Give the volume many small files. False when it had no room for one. */
  unpack(): Promise<boolean> {
    return this.attempt(() => this.publications.unpack())
  }

  /** Fill the volume with a few files of `byteLength`. False when it had no room for one. */
  fill(byteLength: number): Promise<boolean> {
    return this.attempt(() => this.publications.fill(byteLength))
  }

  /** New files take the room of the deleted ones, but never that of what is still being read. */
  private async reuseFreedRoom(): Promise<void> {
    await this.attempt(() => this.addLargeFile())
    await this.target.volume.sync()
    await this.reads.readAllPinned()
  }

  private async addLargeFile(): Promise<void> {
    const large = new Uint8Array(LARGE_BYTES).fill(3)
    await this.target.volume.commitCompleteFile(large, ROOT_INODE, nameOf("a"))
  }

  /** Whoever else made a file wants it to be used like the others. */
  noteFile(inode: InodeId): void {
    this.draws.files.push(inode)
  }

  /** Pin the last few files, as a program does that goes on reading what is deleted. */
  async pinRecent(): Promise<void> {
    for (const inode of this.draws.files.slice(-MOST_PINNED)) await this.reads.pin(inode)
  }

  /** Whatever happened to the files since, the pinned content of each is still there. */
  readAllPinned(): Promise<void> {
    return this.reads.readAllPinned()
  }

  private allActions(): readonly Action[] {
    return [
      [6, () => this.create()],
      [8, () => this.write()],
      [3, () => this.writeThrough()],
      [2, () => this.saveEarlierWrite()],
      [3, () => this.truncate()],
      [3, () => this.remove()],
      [3, () => this.rename()],
      [2, () => this.link()],
      [2, () => this.changeAttributes()],
      [3, () => this.publications.useStage()],
      [3, () => this.publications.installFile()],
      [2, () => this.publications.replaceContent()],
      [1, () => this.publications.replaceSymlink()],
      [3, () => this.publications.repeat()],
      [2, () => this.publications.usePending()],
      [1, () => this.trees.use()],
      [1, () => this.trees.sealFile()],
      [2, () => this.holdOpen()],
      [4, () => this.read()],
      [3, () => this.usePinned()],
      [2, () => this.target.driver.collectGarbage({ minTailTruncateBlocks: 1 })],
      [5, () => this.target.volume.sync()],
      [12, () => this.publications.copyLargeFile()],
      [2, () => this.publications.unpack()],
    ]
  }

  private async unlinkAll(): Promise<void> {
    const directories = [ROOT_INODE]
    for (const parent of directories) {
      for (const { name, ino, kind } of await readEntries(this.target.driver, parent)) {
        if (kind === NodeKinds.DIRECTORY) directories.push(ino)
        // Another operation may have taken the name, and a sealed tree keeps its files.
        else await this.attempt(() => this.apply({ kind: MutationKind.UNLINK, parent, name }))
      }
    }
  }

  private async attempt(work: () => Promise<unknown>): Promise<boolean> {
    const { history } = this.target.volume
    const faultsBefore = history.faultCountAtSave
    try {
      await work()
      return true
    } catch (error) {
      if (!isVfsErrnoError(error) || !EXPECTED.has(error.errno)) throw error
      history.blameDisk(error, "a request", faultsBefore)
      // No fault of the disk damages a block that the volume still uses.
      if (error instanceof CorruptDiskError) {
        history.report(DiskProperty.LIVE_READS, `an operation found damage: ${error.message}`)
      }
      this.lastRefusal = reasonOf(error)
      return false
    }
  }

  private one<T>(values: readonly T[]): T {
    return this.draws.one(values)
  }

  private apply(tx: PreparedMutation) {
    return this.target.volume.apply(tx)
  }

  private async create(): Promise<void> {
    const parent = this.one(this.draws.directories)
    const owner = { uid: this.choose(3), gid: this.choose(3) }
    if (this.choose(6) === 0) {
      const target = nameOf("target/".repeat(1 + this.choose(60)))
      await this.apply({
        kind: MutationKind.SYMLINK,
        parent,
        name: this.draws.name(),
        target,
        ...owner,
      })
      return
    }
    const isDirectory = this.choose(3) === 0
    const { inode } = await this.apply({
      kind: MutationKind.CREATE,
      parent,
      ...owner,
      exclusive: this.choose(2) === 0,
      name: isDirectory ? nameOf(this.one(DIRECTORY_NAMES)) : this.draws.name(),
      nodeKind: isDirectory ? NodeKinds.DIRECTORY : NodeKinds.FILE,
      mode: 0o600 + this.choose(64),
    })
    if (inode?.kind === NodeKinds.DIRECTORY) this.draws.directories.push(inode.ino)
    if (inode?.kind === NodeKinds.FILE) this.draws.files.push(inode.ino)
  }

  /** Makes one if there never was any, so that a short run gets to use it. */
  private async file(): Promise<InodeId> {
    if (this.draws.files.length === 0) await this.publications.installFile()
    return this.draws.file()
  }

  /** Change some bytes of a file. The commit that will hold them can be waited for later. */
  async write(): Promise<void> {
    const inode = await this.file()
    const offset = BigInt(this.one(SIZES))
    const append = this.choose(4) === 0
    const bytes = this.draws.bytes()
    const written = await this.apply({ kind: MutationKind.WRITE, inode, offset, bytes, append })
    if (!written.writeWatermark) return
    this.unsaved.push({ change: written.mutationSeq, commit: written.writeWatermark })
    if (this.unsaved.length > MOST_UNSAVED) this.unsaved.shift()
  }

  private async truncate(): Promise<void> {
    const inode = await this.file()
    await this.apply({ kind: MutationKind.TRUNCATE, inode, size: BigInt(this.one(SIZES)) })
  }

  private async remove(): Promise<void> {
    const parent = this.one(this.draws.directories)
    if (this.choose(4) > 0) {
      await this.apply({ kind: MutationKind.UNLINK, parent, name: this.draws.name() })
      return
    }
    const name = nameOf(this.one(DIRECTORY_NAMES))
    await this.apply({ kind: MutationKind.RMDIR, parent, name })
  }

  private async rename(): Promise<void> {
    const names = this.choose(3) === 0 ? DIRECTORY_NAMES : this.draws.names()
    await this.apply({
      kind: MutationKind.RENAME,
      fromParent: this.one(this.draws.directories),
      fromName: nameOf(this.one(names)),
      toParent: this.one(this.draws.directories),
      toName: nameOf(this.one(names)),
      noReplace: this.choose(5) === 0,
      exchange: this.choose(5) === 0,
    })
  }

  private async link(): Promise<void> {
    const targetIno = await this.file()
    const parent = this.one(this.draws.directories)
    await this.apply({ kind: MutationKind.LINK, parent, name: this.draws.name(), targetIno })
  }

  private async changeAttributes(): Promise<void> {
    const inode = this.choose(4) === 1 ? this.draws.parent() : await this.file()
    if (this.choose(2) === 0) {
      await this.apply({ kind: MutationKind.CHMOD, inode, mode: this.choose(0o7777) })
      return
    }
    const mtimeNs = BigInt(this.choose(1000))
    await this.apply({ kind: MutationKind.SET_TIMES, inode, atimeNs: 5n, mtimeNs })
  }

  /** A synchronous write in one or two parts. The second may only follow the first. */
  private async writeThrough(): Promise<void> {
    const { volume } = this.target
    const inode = await this.file()
    const offset = BigInt(this.one(SIZES))
    const bytes = this.draws.bytes()
    const write = { kind: MutationKind.WRITE, inode, bytes, append: false } as const
    let { writeWatermark, mutationSeq } = await this.apply({ ...write, offset })
    if (this.choose(2) === 1) {
      const next = { ...write, offset: offset + BigInt(bytes.byteLength) }
      const second = await this.apply({ ...next, afterWrite: writeWatermark })
      writeWatermark = second.writeWatermark ?? writeWatermark
      mutationSeq = second.mutationSeq
    }
    if (writeWatermark) await volume.sync(mutationSeq, writeWatermark)
  }

  /** Wait for a write of some time ago, which may be on the disk by now, on its way or still waiting. */
  private async saveEarlierWrite(): Promise<void> {
    if (this.unsaved.length === 0) return
    const { change, commit } = this.one(this.unsaved)
    await this.target.volume.sync(change, commit)
  }

  private async read(): Promise<void> {
    if (this.choose(4) === 1) return this.reads.listDirectory(this.draws.parent())
    await this.reads.readFile(await this.file())
  }

  /** Pin the content of a file, or read or let go of one that was pinned before. */
  private async usePinned(): Promise<void> {
    const { pinned } = this.reads
    const action = this.choose(5)
    if (pinned > 0 && action > 1) {
      const index = this.choose(pinned)
      const read = this.reads.readPinned(index)
      if (action === 4) this.reads.unpin(index)
      return read
    }
    await this.reads.pin(await this.file())
  }

  /** An open file outlives its last name, as an orphan the volume keeps on a list. */
  private async holdOpen(): Promise<void> {
    if (this.open.length > 0 && this.choose(2) === 0) {
      this.target.driver.releaseOpen(this.open.pop()!)
      return
    }
    const inode = await this.file()
    if (!(await this.exists(inode))) return
    this.target.driver.retainOpen(inode)
    this.open.push(inode)
  }

  private async exists(inode: InodeId): Promise<boolean> {
    try {
      await this.target.driver.getattr(ROOT_CALLER, inode)
      return true
    } catch (error) {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return false
      throw error
    }
  }
}
