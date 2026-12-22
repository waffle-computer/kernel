import { NodeKinds } from "../../../../core/node-kinds.js"
import { TmpfsDriver } from "../../../../vfs/tmpfs.js"
import {
  MutationKind,
  ROOT_CALLER,
  type EntryVersion,
  type InodeId,
} from "../../../../vfs/types.js"
import { nameOf } from "./harness.js"
import { ROOT_INODE, type RandomDraws } from "./random-draws.js"
import type { RecordedVolume } from "./recorded-volume.js"

const TREE_NAMES = ["t", "u"]

interface SealedFile {
  readonly targetIno: InodeId
  readonly fileIdentity: string
}

/** Random sealed trees, some with files that are on the volume already. */
export class RandomTrees {
  private readonly published = new Map<string, EntryVersion>()
  private readonly sealed: SealedFile[] = []

  constructor(
    private readonly volume: RecordedVolume,
    private readonly draws: RandomDraws,
  ) {}

  async use(): Promise<void> {
    const { volume, draws } = this
    const name = draws.one(TREE_NAMES)
    const opId = draws.newOpId("tree")
    const expectEntry = this.published.get(name)
    if (expectEntry) {
      await volume.unpublishSealedTree(ROOT_INODE, nameOf(name), { expectEntry, opId })
      this.published.delete(name)
      return
    }
    const durable = draws.durable()
    const { source, file } = await this.source(draws.bytes())
    const linked = this.sealed.length > 0 && draws.choose(2) === 1
    const externalLinks = linked ? new Map([[file, draws.one(this.sealed)]]) : undefined
    const options = { exclusive: true, durable, opId, externalLinks }
    const { entryVersion } = await volume.publishSealedTree(
      ROOT_INODE,
      nameOf(name),
      source,
      options,
    )
    this.published.set(name, entryVersion)
  }

  /** A file that never changes again, for a tree to link. */
  async sealFile(): Promise<void> {
    const { volume, draws } = this
    const options = { sealed: true, mode: 0o444, durable: draws.durable() }
    const { targetIno } = await volume.commitCompleteFile(
      draws.bytes(),
      draws.parent(),
      draws.name(),
      options,
    )
    const { fileIdentity } = await volume.driver.getattr(ROOT_CALLER, targetIno)
    this.sealed.push({ targetIno, fileIdentity })
  }

  async unpublishAll(): Promise<void> {
    for (const [name, expectEntry] of this.published) {
      const opId = this.draws.newOpId("tree")
      await this.volume.unpublishSealedTree(ROOT_INODE, nameOf(name), { expectEntry, opId })
    }
    this.published.clear()
  }

  private async source(bytes: Uint8Array) {
    const source = new TmpfsDriver()
    const make = async (parent: InodeId, name: string, nodeKind: "file" | "directory") => {
      const { inode } = await source.apply(ROOT_CALLER, {
        kind: MutationKind.CREATE,
        parent,
        name: nameOf(name),
        nodeKind,
        mode: 0o755,
        uid: 0,
        gid: 0,
        exclusive: true,
      })
      return inode!.ino
    }
    const lib = await make(source.rootInode, "lib", NodeKinds.DIRECTORY)
    const file = await make(lib, "index", NodeKinds.FILE)
    const write = { kind: MutationKind.WRITE, inode: file, offset: 0n, append: false } as const
    await source.apply(ROOT_CALLER, { ...write, bytes })
    const link = { parent: source.rootInode, name: nameOf("alias"), targetIno: file }
    await source.apply(ROOT_CALLER, { kind: MutationKind.LINK, ...link })
    return { source, file }
  }
}
