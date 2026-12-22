import { NodeKinds } from "../../../../core/node-kinds.js"
import type { FileStageHandle } from "../../../../vfs/diskfs/engine.js"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.js"
import { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  MutationKind,
  ROOT_CALLER,
  type EntryVersion,
  type InodeId,
  type PreparedMutation,
} from "../../../../vfs/types.js"
import { nameOf, type TestVolume } from "./harness.js"
import type { LogicalTree } from "./logical-tree.js"

/** Answers a number below its argument. */
export type Choose = (below: number) => number

const ROOT_INODE: InodeId = 1n
const FILE_NAMES = ["a", "b", "c", "d", "e"]
const DIRECTORY_NAMES = ["p", "q", "r"]
const TREE_NAMES = ["t", "u"]
/** One byte for the plainest choice, then around the inline limit, a block edge and a few blocks. */
const SIZES = [1, 0, 200, 256, 257, 4095, 4096, 4097, 9000, 20_000]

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

/** Random work on one volume, drawn from `choose` alone. It uses every way to change a volume. */
export class RandomOperations {
  private readonly directories: InodeId[] = [ROOT_INODE]
  private readonly files: InodeId[] = []
  private readonly open: InodeId[] = []
  private readonly stages: FileStageHandle[] = []
  private readonly trees = new Map<string, EntryVersion>()
  private opCount = 0

  constructor(
    private readonly target: Pick<TestVolume, "driver" | "volume">,
    private readonly choose: Choose,
    /** What the volume already holds. */
    existing: LogicalTree = new Map(),
  ) {
    for (const { kind, ino } of new Set(existing.values())) {
      if (ino === undefined || ino === ROOT_INODE) continue
      if (kind === NodeKinds.DIRECTORY) this.directories.push(ino)
      if (kind === NodeKinds.FILE) this.files.push(ino)
    }
  }

  /** One operation. False when the volume refused it. */
  step(): Promise<boolean> {
    return this.attempt(() =>
      this.pick([
        [6, () => this.create()],
        [8, () => this.write()],
        [3, () => this.truncate()],
        [3, () => this.remove()],
        [3, () => this.rename()],
        [2, () => this.link()],
        [2, () => this.changeAttributes()],
        [3, () => this.useStage()],
        [3, () => this.installFile()],
        [2, () => this.replaceContent()],
        [1, () => this.replaceSymlink()],
        [1, () => this.useTree()],
        [2, () => this.holdOpen()],
        [1, () => this.target.volume.collectGarbage({ minTailTruncateBlocks: 1 })],
        [5, () => this.target.volume.sync()],
      ]),
    )
  }

  /**
   * Fill the volume, delete everything and collect, so that the disk can take whole extents back.
   * A collection keeps what either of the last two roots names, so both have to be past the
   * deletes. False when the volume refused a part of it.
   */
  empty(): Promise<boolean> {
    return this.attempt(async () => {
      const { volume } = this.target
      const large = new Uint8Array(LARGE_BYTES).fill(3)
      // A small volume may have no room for it, but can still be emptied.
      await this.attempt(() => volume.commitCompleteFile(large, ROOT_INODE, nameOf("a")))
      for (const inode of this.open.splice(0)) volume.releaseOpen(inode)
      for (const stage of this.stages.splice(0)) await volume.abortFileStage(stage)
      for (const [name, expectEntry] of this.trees) {
        const opId = `tree-${this.opCount++}`
        await volume.unpublishSealedTree(ROOT_INODE, nameOf(name), { expectEntry, opId })
      }
      this.trees.clear()
      await this.unlinkAll()
      for (const mode of [0o700, 0o755]) {
        await this.apply({ kind: MutationKind.CHMOD, inode: ROOT_INODE, mode })
        await volume.sync()
      }
      await volume.collectGarbage()
    })
  }

  private async unlinkAll(): Promise<void> {
    const directories = [ROOT_INODE]
    for (const parent of directories) {
      for (const { name, ino, kind } of await this.target.volume.list(parent)) {
        if (kind === NodeKinds.DIRECTORY) directories.push(ino)
        // Another operation may have taken the name, and a sealed tree keeps its files.
        else await this.attempt(() => this.apply({ kind: MutationKind.UNLINK, parent, name }))
      }
    }
  }

  /** Every request goes through the recorded volume, which judges what it is refused with. */
  private async attempt(work: () => Promise<unknown>): Promise<boolean> {
    try {
      await work()
      return true
    } catch (error) {
      if (!isVfsErrnoError(error) || !EXPECTED.has(error.errno)) throw error
      return false
    }
  }

  private pick(actions: readonly (readonly [number, () => Promise<unknown>])[]): Promise<unknown> {
    const total = actions.reduce((sum, [weight]) => sum + weight, 0)
    let rest = this.choose(total)
    for (const [weight, action] of actions) {
      if (rest < weight) return action()
      rest -= weight
    }
    throw new Error("The weights do not add up")
  }

  private one<T>(values: readonly T[]): T {
    return values[this.choose(values.length)]!
  }

  private bytes(): Uint8Array {
    return new Uint8Array(this.one(SIZES)).fill(1 + this.choose(250))
  }

  private name(): Uint8Array {
    return nameOf(this.one(FILE_NAMES))
  }

  /** An operation number, sometimes one that was used before. */
  private opId(): { readonly opId?: string } {
    if (this.choose(2) === 0) return {}
    if (this.choose(4) > 0) this.opCount++
    return { opId: `op-${this.opCount}` }
  }

  private durable(): boolean {
    return this.choose(2) === 0
  }

  private apply(tx: PreparedMutation) {
    return this.target.volume.apply(tx)
  }

  private async create(): Promise<void> {
    const parent = this.one(this.directories)
    const owner = { uid: this.choose(3), gid: this.choose(3) }
    if (this.choose(6) === 0) {
      const target = nameOf("target/".repeat(1 + this.choose(60)))
      await this.apply({ kind: MutationKind.SYMLINK, parent, name: this.name(), target, ...owner })
      return
    }
    const isDirectory = this.choose(3) === 0
    const { inode } = await this.apply({
      kind: MutationKind.CREATE,
      parent,
      ...owner,
      exclusive: this.choose(2) === 0,
      name: isDirectory ? nameOf(this.one(DIRECTORY_NAMES)) : this.name(),
      nodeKind: isDirectory ? NodeKinds.DIRECTORY : NodeKinds.FILE,
      mode: 0o600 + this.choose(64),
    })
    if (inode?.kind === NodeKinds.DIRECTORY) this.directories.push(inode.ino)
    if (inode?.kind === NodeKinds.FILE) this.files.push(inode.ino)
  }

  /** Makes one if there never was any, so that a short run gets to use it. */
  private async file(): Promise<InodeId> {
    if (this.files.length === 0) await this.installFile()
    return this.one(this.files)
  }

  private async write(): Promise<void> {
    const inode = await this.file()
    const offset = BigInt(this.one(SIZES))
    const append = this.choose(4) === 0
    await this.apply({ kind: MutationKind.WRITE, inode, offset, bytes: this.bytes(), append })
  }

  private async truncate(): Promise<void> {
    const inode = await this.file()
    await this.apply({ kind: MutationKind.TRUNCATE, inode, size: BigInt(this.one(SIZES)) })
  }

  private async remove(): Promise<void> {
    const parent = this.one(this.directories)
    if (this.choose(4) > 0) {
      await this.apply({ kind: MutationKind.UNLINK, parent, name: this.name() })
      return
    }
    const name = nameOf(this.one(DIRECTORY_NAMES))
    await this.apply({ kind: MutationKind.RMDIR, parent, name })
  }

  private async rename(): Promise<void> {
    const names = this.choose(3) === 0 ? DIRECTORY_NAMES : FILE_NAMES
    await this.apply({
      kind: MutationKind.RENAME,
      fromParent: this.one(this.directories),
      fromName: nameOf(this.one(names)),
      toParent: this.one(this.directories),
      toName: nameOf(this.one(names)),
      noReplace: this.choose(5) === 0,
      exchange: this.choose(5) === 0,
    })
  }

  private async link(): Promise<void> {
    const targetIno = await this.file()
    const parent = this.one(this.directories)
    await this.apply({ kind: MutationKind.LINK, parent, name: this.name(), targetIno })
  }

  private async changeAttributes(): Promise<void> {
    const inode = this.one(this.files.concat(this.directories))
    if (this.choose(2) === 0) {
      await this.apply({ kind: MutationKind.CHMOD, inode, mode: this.choose(0o7777) })
      return
    }
    const mtimeNs = BigInt(this.choose(1000))
    await this.apply({ kind: MutationKind.SET_TIMES, inode, atimeNs: 5n, mtimeNs })
  }

  private async useStage(): Promise<void> {
    const { volume } = this.target
    if (this.stages.length === 0 || this.choose(3) === 0) {
      this.stages.push(await volume.openFileStage({ mode: 0o640, uid: 1, gid: 2 }))
      return
    }
    const stage = this.one(this.stages)
    const action = this.choose(4)
    if (action < 2) return volume.appendFileStage(stage, this.bytes())
    this.stages.splice(this.stages.indexOf(stage), 1)
    if (action === 2) return volume.abortFileStage(stage)
    const parent = this.one(this.directories)
    const options = { durable: this.durable(), ...this.opId() }
    const name = this.name()
    const { targetIno } =
      this.choose(3) === 0
        ? await volume.replaceContentFromStage(stage, parent, name, options)
        : await volume.commitFileStage(stage, parent, name, options)
    this.files.push(targetIno)
  }

  private async installFile(): Promise<void> {
    const options = { durable: this.durable(), mode: 0o755, uid: 4, ...this.opId() }
    const parent = this.one(this.directories)
    const { volume } = this.target
    const file = await volume.commitCompleteFile(this.bytes(), parent, this.name(), options)
    this.files.push(file.targetIno)
  }

  private async replaceContent(): Promise<void> {
    const options = { durable: this.durable(), ...this.opId() }
    const parent = this.one(this.directories)
    await this.target.volume.replaceContentComplete(this.bytes(), parent, this.name(), options)
  }

  private async replaceSymlink(): Promise<void> {
    const target = nameOf("elsewhere")
    if (this.choose(4) === 1) {
      const place = { parent: this.one(this.directories), name: this.name(), exclusive: false }
      await this.apply({ kind: MutationKind.REPLACE_SYMLINK, ...place, target, uid: 0, gid: 0 })
      return
    }
    const options = { durable: this.durable(), ...this.opId() }
    const parent = this.one(this.directories)
    await this.target.volume.replaceSymlinkWithReceipt(parent, this.name(), target, options)
  }

  private async useTree(): Promise<void> {
    const { volume } = this.target
    const name = this.one(TREE_NAMES)
    const opId = `tree-${this.opCount++}`
    const published = this.trees.get(name)
    if (published) {
      await volume.unpublishSealedTree(1n, nameOf(name), { expectEntry: published, opId })
      this.trees.delete(name)
      return
    }
    const source = await this.treeSource()
    const options = { exclusive: true, durable: this.durable(), opId }
    const { entryVersion } = await volume.publishSealedTree(1n, nameOf(name), source, options)
    this.trees.set(name, entryVersion)
  }

  private async treeSource(): Promise<TmpfsDriver> {
    const source = new TmpfsDriver()
    const owner = { uid: 0, gid: 0, exclusive: true }
    const make = async (parent: InodeId, name: string, nodeKind: "file" | "directory") => {
      const { inode } = await source.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent,
        name: nameOf(name),
        nodeKind,
        mode: 0o755,
        ...owner,
      })
      return inode!.ino
    }
    const lib = await make(source.rootInode, "lib", NodeKinds.DIRECTORY)
    const file = await make(lib, "index", NodeKinds.FILE)
    const bytes = this.bytes()
    await source.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode: file,
      offset: 0n,
      bytes,
      append: false,
    })
    const link = { parent: source.rootInode, name: nameOf("alias"), targetIno: file }
    await source.apply(ROOT_CALLER, { kind: MutationKind.LINK, ...link })
    return source
  }

  /** An open file outlives its last name, as an orphan the volume keeps on a list. */
  private async holdOpen(): Promise<void> {
    if (this.open.length > 0 && this.choose(2) === 0) {
      this.target.volume.releaseOpen(this.open.pop()!)
      return
    }
    const inode = await this.file()
    if (!(await this.exists(inode))) return
    this.target.volume.retainOpen(inode)
    this.open.push(inode)
  }

  private async exists(inode: InodeId): Promise<boolean> {
    try {
      await this.target.volume.getattr(inode)
      return true
    } catch (error) {
      if (isVfsErrnoError(error) && error.errno === Errno.ENOENT) return false
      throw error
    }
  }
}
