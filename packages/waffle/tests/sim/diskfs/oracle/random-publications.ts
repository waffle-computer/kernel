import { digestToHex } from "../../../../vfs/diskfs/codec.js"
import { Sha256Hasher } from "../../../../vfs/diskfs/crc32.js"
import type { FileStageHandle } from "../../../../vfs/diskfs/engine.js"
import { NodeKinds } from "../../../../core/node-kinds.js"
import { MutationKind, ROOT_CALLER } from "../../../../vfs/types.js"
import type { AppendWatch } from "./append-watch.js"
import { nameOf } from "./harness.js"
import { DiskProperty } from "./properties.js"
import { ROOT_INODE, SIZES, type RandomDraws } from "./random-draws.js"
import type { RecordedVolume } from "./recorded-volume.js"

/**
 * What a program that copies a large file appends at once. A stage writes blocks early for every
 * 256 KiB, before anything names them: twice, four times and once.
 */
const LONG_PARTS = [600_000, 1_100_000, 270_000]

/** Enough small files that no tree fits in one page. */
const UNPACKED_FILES = 40

/** Operations that are asked again and again, each always with the same arguments. */
const REPEATED = 5

/** Bytes that a pending file can wait for, by their digest. */
const LATER_CONTENTS: ReadonlyMap<string, Uint8Array> = new Map(
  SIZES.map((size) => {
    const bytes = new Uint8Array(size).fill(9)
    const hasher = new Sha256Hasher()
    hasher.update(bytes)
    return [digestToHex(hasher.digest()), bytes]
  }),
)

interface Place {
  readonly parent: bigint
  readonly name: Uint8Array
}

/** Random publications: whole files, stages, links, and the bytes of files that wait for them. */
export class RandomPublications {
  private readonly stages: FileStageHandle[] = []
  /** Where the last file was made whose bytes come later. */
  private pendingAt: Place | undefined

  constructor(
    private readonly volume: RecordedVolume,
    private readonly draws: RandomDraws,
    private readonly watch: AppendWatch,
  ) {}

  async useStage(): Promise<void> {
    const { volume, draws } = this
    if (this.stages.length === 0 || draws.choose(3) === 0) {
      this.stages.push(await volume.openFileStage({ mode: 0o640, uid: 1, gid: 2 }))
      return
    }
    const stage = draws.one(this.stages)
    const action = draws.choose(4)
    if (action < 2) return this.watch.append(stage, draws.bytes())
    this.stages.splice(this.stages.indexOf(stage), 1)
    if (action === 2) return volume.abortFileStage(stage)
    const parent = draws.parent()
    const options = { durable: draws.durable(), ...draws.opId() }
    const name = draws.name()
    if (draws.choose(3) === 0) {
      await volume.replaceContentFromStage(stage, parent, name, options)
      return
    }
    const { targetIno } = await volume.commitFileStage(stage, parent, name, options)
    draws.files.push(targetIno)
  }

  /** Copy a large file in one or two long parts. One that was cut short stays among the stages. */
  async copyLargeFile(): Promise<void> {
    const { volume, draws } = this
    const part = new Uint8Array(draws.one(LONG_PARTS)).fill(1 + draws.choose(250))
    const isLonger = draws.choose(3) === 1
    const name = draws.name()
    const stage = await volume.openFileStage({ mode: 0o640 })
    this.stages.push(stage)
    await this.watch.append(stage, part)
    if (isLonger) await this.watch.append(stage, part)
    const place = this.stages.indexOf(stage)
    // Whoever emptied the volume meanwhile gave it up.
    if (place < 0) return
    this.stages.splice(place, 1)
    const { targetIno } = await volume.commitFileStage(stage, ROOT_INODE, name, { durable: false })
    draws.files.push(targetIno)
  }

  /** Make many small files, as unpacking an archive does. */
  async unpack(): Promise<void> {
    const { volume, draws } = this
    const bytes = draws.bytes()
    for (let file = 0; file < UNPACKED_FILES; file++) {
      const name = nameOf(`unpacked-${file}`)
      const { targetIno } = await volume.commitCompleteFile(bytes, ROOT_INODE, name, {
        durable: false,
      })
      draws.files.push(targetIno)
    }
  }

  async abortStages(): Promise<void> {
    for (const stage of this.stages.splice(0)) await this.volume.abortFileStage(stage)
  }

  async installFile(): Promise<void> {
    const { draws } = this
    const options = { durable: draws.durable(), mode: 0o755, uid: 4, ...draws.opId() }
    const { targetIno } = await this.volume.commitCompleteFile(
      draws.bytes(),
      draws.parent(),
      draws.name(),
      options,
    )
    draws.files.push(targetIno)
  }

  /** Give one file after the other `byteLength` bytes, until the volume refuses one. */
  async fill(byteLength: number): Promise<void> {
    const bytes = new Uint8Array(byteLength).fill(6)
    const names = this.draws.names().map(nameOf)
    for (const name of names) {
      const options = { durable: false }
      const { targetIno } = await this.volume.commitCompleteFile(bytes, ROOT_INODE, name, options)
      this.draws.files.push(targetIno)
    }
  }

  async replaceContent(): Promise<void> {
    const { draws } = this
    const options = { durable: draws.durable(), ...draws.opId() }
    await this.volume.replaceContentComplete(draws.bytes(), draws.parent(), draws.name(), options)
  }

  async replaceSymlink(): Promise<void> {
    const { draws } = this
    const options = { durable: draws.durable(), ...draws.opId() }
    const target = nameOf("elsewhere")
    await this.volume.replaceSymlinkWithReceipt(draws.parent(), draws.name(), target, options)
  }

  /**
   * One of a few operations whose arguments follow from its number alone. Whoever asks for it after
   * the first time, also after a crash, repeats an operation whose answer it may have missed.
   */
  async repeat(): Promise<void> {
    const { draws } = this
    const number = draws.choose(REPEATED)
    const first = this.ask(number, draws.durable(), draws.choose(3) === 1)
    if (draws.choose(3) !== 1) return first
    // Whoever lost patience asks again while the first request, or a save of it, is under way.
    const saved = draws.choose(2) === 1 ? this.volume.sync() : undefined
    const again = this.ask(number, draws.durable(), false)
    const outcomes = await Promise.allSettled([first, saved, again])
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason
  }

  private async ask(number: number, durable: boolean, staged: boolean): Promise<void> {
    const { volume, draws } = this
    const options = { durable, opId: `again-${number}` }
    const name = nameOf(draws.names()[number]!)
    const bytes = new Uint8Array(SIZES[2 * number]!).fill(100 + number)
    if (!staged && number === 0) {
      await volume.replaceContentComplete(bytes, ROOT_INODE, name, options)
      return
    }
    if (!staged) {
      await volume.commitCompleteFile(bytes, ROOT_INODE, name, options)
      return
    }
    const stage = await volume.openFileStage({ mode: 0o644 })
    await volume.appendFileStage(stage, bytes)
    if (number === 0) await volume.replaceContentFromStage(stage, ROOT_INODE, name, options)
    else await volume.commitFileStage(stage, ROOT_INODE, name, options)
  }

  /**
   * Create a file whose size and digest are known before its bytes, bring such a file its bytes, or
   * empty it.
   */
  async usePending(): Promise<void> {
    const { volume, draws } = this
    const { parent, name } = this.pendingAt ?? { parent: draws.parent(), name: draws.name() }
    this.pendingAt = undefined
    const durable = draws.durable()
    const found = await volume.driver.lookup(ROOT_CALLER, parent, name)
    if (found?.inode.pendingDigest === undefined) return this.createPending(parent, name)
    const { ino, fileIdentity, contentVersion, pendingDigest } = found.inode
    // Whoever gives up waiting empties the file, which is then like any other.
    if (draws.choose(3) === 1) {
      await volume.apply({ kind: MutationKind.TRUNCATE, inode: ino, size: 0n })
      return
    }
    const fill = { ino, version: { file: fileIdentity, content: contentVersion } }
    const bytes = LATER_CONTENTS.get(pendingDigest)
    if (!bytes) {
      const detail = `inode ${ino} waits for bytes that nobody promised`
      volume.history.report(DiskProperty.LIVE_READS, detail)
      return
    }
    await volume.replaceContentComplete(bytes, parent, name, { fill, durable })
  }

  private async createPending(parent: bigint, name: Uint8Array): Promise<void> {
    const mode = 0o644
    const [sha256, bytes] = this.draws.one(Array.from(LATER_CONTENTS))
    const { inode } = await this.volume.apply({
      kind: MutationKind.CREATE,
      parent,
      name,
      nodeKind: NodeKinds.FILE,
      mode,
      uid: 0,
      gid: 0,
      exclusive: true,
      pending: { mode, size: BigInt(bytes.byteLength), sha256 },
    })
    if (!inode) return
    this.draws.files.push(inode.ino)
    this.pendingAt = { parent, name }
  }
}
