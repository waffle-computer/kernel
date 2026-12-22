import { expect } from "bun:test"
import { NodeKinds } from "../../core/node-kinds.js"
import type { EpochBlocks } from "../../vfs/diskfs/commit/epoch-blocks.js"
import type { ExtentWriteBatchItem } from "../../vfs/diskfs/disk.js"
import type { DiskfsOpenOptions } from "../../vfs/diskfs/engine.js"
import { DiskfsDriver } from "../../vfs/diskfs/index.js"
import type { DiskRevisions, PendingBlockStore } from "../../vfs/diskfs/revision-pins.js"
import type { DiskfsRoots } from "../../vfs/diskfs/root-record.js"
import type { FileStageHandle } from "../../vfs/diskfs/stages.js"
import { Errno, VfsErrnoError } from "../../vfs/index.js"
import {
  BLOCK_SIZE,
  MutationKind,
  ROOT_CALLER,
  type AppliedMutation,
  type ContentRoot,
  type InodeId,
  type PreparedMutation,
} from "../../vfs/types.js"
import { enc, Gate } from "./diskfs-publication.js"
import { noRoom, SiteDisk } from "./site-disk.ts"

/** The driver state these tests look at; none of it is public API. */
interface VolumeState {
  readonly blocks: EpochBlocks
  readonly pendingBlocks: PendingBlockStore
  readonly revisions: DiskRevisions
  readonly roots: DiskfsRoots
}

export const BAD_READ = "one bad read"

/**
 * A site that writes a batch block by block, so one that does not fit is written in part. After a
 * crash it can also hold every write that was not flushed yet.
 */
export class TornDisk extends SiteDisk {
  /** Refuses every batch after half of it, as a site does when others take the room. */
  refusing = false
  batches = 0
  /** The read that fails, counted from now; none at 0. */
  failReadIn = 0
  private unflushed: ExtentWriteBatchItem[] = []

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.batches++
    const accepted = this.refusing ? items.slice(0, items.length >> 1) : items
    for (const item of accepted) {
      await super.writeBatch([item])
      this.unflushed.push(item)
    }
    if (this.refusing) throw noRoom()
  }

  override async read(...args: Parameters<SiteDisk["read"]>): Promise<void> {
    if (this.failReadIn > 0 && --this.failReadIn === 0) {
      throw new VfsErrnoError(Errno.EIO, BAD_READ)
    }
    return super.read(...args)
  }

  override async publishRoot(...args: Parameters<SiteDisk["publishRoot"]>): Promise<void> {
    const written = this.unflushed.length
    await super.publishRoot(...args)
    this.unflushed.splice(0, written)
  }

  /**
   * What a crash now leaves, if it loses every write since the last flush, and if it loses none. There
   * is room again when it is mounted, since a mount has to save what it cleans up.
   */
  crashes(): readonly Promise<SiteDisk>[] {
    const lost = this.cloneAfterCrash()
    const kept = this.cloneAfterCrash()
    lost.blocks = Number.POSITIVE_INFINITY
    kept.blocks = Number.POSITIVE_INFINITY
    const rewritten = kept.writeBatch(this.unflushed.slice())
    return [Promise.resolve(lost), rewritten.then(() => kept)]
  }
}

interface FileCopy {
  readonly ino: InodeId
  readonly bytes: Uint8Array
}

/** A stage, and what was put in it. */
export interface StageCopy {
  readonly handle: FileStageHandle
  bytes: Uint8Array
}

/** A pinned revision, and a copy of what the file held then. */
export interface Pin {
  readonly revision: ContentRoot
  readonly bytes: Uint8Array
}

type Files = ReadonlyMap<string, FileCopy>

/** What a crash left, and the files that have to be on it. */
export interface CrashImage {
  readonly disk: Promise<SiteDisk>
  readonly saved: Files
}

let stamps = 0

/** Bytes that no other call returned, so a mix-up of blocks shows. */
export function freshBytes(length: number): Uint8Array<ArrayBuffer> {
  const words = new Uint32Array(Math.ceil(length / Uint32Array.BYTES_PER_ELEMENT))
  for (let word = 0; word < words.length; word++) words[word] = ++stamps
  return new Uint8Array(words.buffer, 0, length).slice()
}

/**
 * A volume together with a plain copy of what it should hold: its files, its pinned revisions, and
 * the files as the last commit to land saved them.
 */
export class ModelVolume {
  readonly state: VolumeState
  readonly files = new Map<string, FileCopy>()
  readonly pins: Pin[] = []
  private rootGate: Gate | undefined
  private saved: Files = new Map()

  private constructor(
    readonly driver: DiskfsDriver,
    readonly disk: TornDisk,
  ) {
    this.state = driver as unknown as VolumeState
    let publishing: Files = this.saved
    disk.beforePublish = async () => {
      publishing = new Map(this.files)
      const gate = this.rootGate
      this.rootGate = undefined
      await gate?.wait()
    }
    disk.onPublished = () => {
      this.saved = publishing
    }
  }

  static async open(options: DiskfsOpenOptions = {}, reserving = false): Promise<ModelVolume> {
    const disk = new TornDisk(reserving)
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false, ...options })
    return new ModelVolume(driver, disk)
  }

  /** The next root is not published before this gate opens. */
  holdRoot(): Gate {
    const gate = new Gate()
    this.rootGate = gate
    return gate
  }

  private apply(tx: PreparedMutation): Promise<AppliedMutation> {
    return this.driver.apply(ROOT_CALLER, tx)
  }

  file(name: string): FileCopy {
    const found = this.files.get(name)
    if (!found) throw new Error(`No file ${name}`)
    return found
  }

  /** The page at the top of the tree that maps files to their blocks. */
  get mapRoot(): bigint {
    return this.state.roots.fileBlocks.pbn
  }

  async create(name: string): Promise<void> {
    const { inode } = await this.apply({
      kind: MutationKind.CREATE,
      parent: this.driver.rootInode,
      name: enc.encode(name),
      nodeKind: NodeKinds.FILE,
      mode: 0o644,
      uid: 0,
      gid: 0,
      exclusive: true,
    })
    this.files.set(name, { ino: inode!.ino, bytes: new Uint8Array() })
  }

  async write(name: string, bytes: Uint8Array, offset = 0): Promise<void> {
    const { ino, bytes: before } = this.file(name)
    const after = new Uint8Array(Math.max(before.byteLength, offset + bytes.byteLength))
    after.set(before)
    after.set(bytes, offset)
    await this.apply({
      kind: MutationKind.WRITE,
      inode: ino,
      offset: BigInt(offset),
      bytes,
      append: false,
    })
    this.files.set(name, { ino, bytes: after })
  }

  async truncate(name: string, size: number): Promise<void> {
    const { ino, bytes } = this.file(name)
    await this.apply({ kind: MutationKind.TRUNCATE, inode: ino, size: BigInt(size) })
    this.files.set(name, { ino, bytes: bytes.slice(0, size) })
  }

  async chmod(name: string, mode: number): Promise<void> {
    await this.apply({ kind: MutationKind.CHMOD, inode: this.file(name).ino, mode })
  }

  async rename(from: string, to: string): Promise<void> {
    await this.apply({
      kind: MutationKind.RENAME,
      fromParent: this.driver.rootInode,
      fromName: enc.encode(from),
      toParent: this.driver.rootInode,
      toName: enc.encode(to),
      noReplace: false,
      exchange: false,
    })
    this.files.set(to, this.file(from))
    this.files.delete(from)
  }

  async unlink(name: string): Promise<void> {
    await this.apply({
      kind: MutationKind.UNLINK,
      parent: this.driver.rootInode,
      name: enc.encode(name),
    })
    this.files.delete(name)
  }

  /** Unlink a file that a program has open. It stays readable until `close` is called. */
  async unlinkOpen(name: string): Promise<{ readonly file: FileCopy; close(): void }> {
    const file = this.file(name)
    this.driver.retainOpen(file.ino)
    await this.unlink(name)
    return { file, close: () => this.driver.releaseOpen(file.ino) }
  }

  async openStage(): Promise<StageCopy> {
    return { handle: await this.driver.openFileStage(), bytes: new Uint8Array() }
  }

  async appendStage(stage: StageCopy, bytes: Uint8Array): Promise<void> {
    await this.driver.appendFileStage(stage.handle, bytes)
    stage.bytes = new Uint8Array(Buffer.concat([stage.bytes, bytes]))
  }

  /** Make a stage the file `name`, without waiting for it to be saved. */
  async publishStage(stage: StageCopy, name: string): Promise<void> {
    const { targetIno } = await this.driver.commitFileStage(
      stage.handle,
      this.driver.rootInode,
      enc.encode(name),
      { durable: false },
    )
    this.files.set(name, { ino: targetIno, bytes: stage.bytes })
  }

  async sync(): Promise<void> {
    await this.driver.sync(0n)
  }

  async pin(name: string): Promise<Pin> {
    const { ino, bytes } = this.file(name)
    const pin = { revision: await this.driver.captureRevision(ROOT_CALLER, ino), bytes }
    this.pins.push(pin)
    return pin
  }

  release(pin: Pin): void {
    this.pins.splice(this.pins.indexOf(pin), 1)
    this.driver.releaseRevision(pin.revision)
  }

  async expectPinned(pin: Pin): Promise<void> {
    const size = pin.bytes.byteLength
    const pages = await this.driver.readPages(pin.revision, 0n, Math.ceil(size / BLOCK_SIZE))
    expect(new Uint8Array(Buffer.concat(pages)).slice(0, size)).toEqual(pin.bytes.slice())
  }

  async expectAllPinned(): Promise<void> {
    for (const pin of this.pins) await this.expectPinned(pin)
  }

  /** The rule for pins: a waiting page that a pinned revision can reach is as it was. */
  expectReachablePagesUntouched(): void {
    const { pendingBlocks, revisions } = this.state
    for (const { pinnedPending } of revisions.pinned.values())
      for (const [pbn, bytes] of pinnedPending) {
        const now = pendingBlocks.get(pbn)
        if (now !== undefined && now !== bytes) throw new Error(`Block ${pbn} changed in place`)
      }
  }

  /** The volume counts each block that waits once, and only blocks that no commit holds. */
  expectWaitingCounted(): void {
    const { pendingBlocks, blocks } = this.state
    const waiting = pendingBlocks.unfrozenPbns()
    expect(pendingBlocks.unfrozenCount).toBe(waiting.length)
    expect(waiting.filter((pbn) => !blocks.isNew(pbn))).toEqual([])
  }

  /** The blocks that wait for the next commit. */
  waiting(): ReadonlyMap<bigint, Uint8Array> {
    const { pendingBlocks } = this.state
    return new Map(pendingBlocks.unfrozenPbns().map((pbn) => [pbn, pendingBlocks.get(pbn)!]))
  }

  async expectFiles(): Promise<void> {
    await expectHolds(this.driver, this.files)
  }

  crashImages(): readonly CrashImage[] {
    const { saved } = this
    return this.disk.crashes().map((disk) => ({ disk, saved }))
  }

  /** What a crash now leaves is what the last commit to land saved. */
  async expectSaved(images = this.crashImages()): Promise<void> {
    for (const { disk, saved } of images) {
      const again = await DiskfsDriver.open(await disk, { autoGc: false })
      await expectHolds(again, saved)
      await again.release()
    }
  }

  async close(): Promise<void> {
    for (const pin of this.pins.slice()) this.release(pin)
    await this.driver.release()
  }
}

export async function expectInode(driver: DiskfsDriver, file: FileCopy): Promise<void> {
  const size = file.bytes.byteLength
  const read = new Uint8Array(size + 1)
  expect(await driver.readRange(ROOT_CALLER, file.ino, 0n, read)).toBe(size)
  expect(read.slice(0, size)).toEqual(file.bytes.slice())
}

async function expectHolds(driver: DiskfsDriver, files: Files): Promise<void> {
  for (const [name, file] of files) {
    const found = await driver.lookup(ROOT_CALLER, driver.rootInode, enc.encode(name))
    expect(found?.inode.ino).toBe(file.ino)
    await expectInode(driver, file)
  }
  const listed = await driver.readDirectory(ROOT_CALLER, driver.rootInode, {}, files.size + 1)
  expect(listed.entries.length).toBe(files.size)
}
