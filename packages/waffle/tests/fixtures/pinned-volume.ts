import { expect } from "bun:test"
import { NodeKinds } from "../../core/node-kinds.js"
import type { EpochBlocks } from "../../vfs/diskfs/commit/epoch-blocks.js"
import type { ExtentWriteBatchItem } from "../../vfs/diskfs/disk.js"
import type { DiskfsOpenOptions } from "../../vfs/diskfs/engine.js"
import { DiskfsDriver, type FaultingMemoryDisk } from "../../vfs/diskfs/index.js"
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
import { enc, PublicationDisk } from "./diskfs-publication.js"
import { noRoom } from "./site-disk.ts"

/** The driver state these tests look at; none of it is public API. */
interface VolumeState {
  readonly blocks: EpochBlocks
  readonly pendingBlocks: PendingBlockStore
  readonly revisions: DiskRevisions
  readonly roots: DiskfsRoots
  withOpRollback<T>(op: () => Promise<T>): Promise<T>
}

export const BAD_READ = "one bad read"

/** Can hold a commit back, refuse half of one, and fail one read. */
export class ControlledDisk extends PublicationDisk {
  full = false
  refusals = 0
  /** The read that fails, counted from now; none at 0. */
  failReadIn = 0
  /** Called when a root is about to be published. What it answers is called once that landed. */
  onPublish: (() => () => void) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (!this.full) return super.writeBatch(items)
    this.refusals++
    await super.writeBatch(items.slice(0, items.length >> 1))
    throw noRoom()
  }

  override async read(...args: Parameters<PublicationDisk["read"]>): Promise<void> {
    if (this.failReadIn > 0 && --this.failReadIn === 0) {
      throw new VfsErrnoError(Errno.EIO, BAD_READ)
    }
    return super.read(...args)
  }

  override async publishRoot(...args: Parameters<PublicationDisk["publishRoot"]>): Promise<void> {
    const landed = this.onPublish?.()
    await super.publishRoot(...args)
    landed?.()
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

type Files = ReadonlyMap<string, FileCopy>

/** A pinned revision, and a copy of what the file held then. */
export interface Pin {
  readonly revision: ContentRoot
  readonly bytes: Uint8Array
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
 * what the last commit to land saved. The caches are as small as they get, so reads reach the disk.
 */
export class PinnedVolume {
  readonly state: VolumeState
  readonly files = new Map<string, FileCopy>()
  readonly pins: Pin[] = []
  private saved: Files = new Map()

  private constructor(
    readonly driver: DiskfsDriver,
    readonly disk: ControlledDisk,
  ) {
    this.state = driver as unknown as VolumeState
    disk.onPublish = () => {
      const held = new Map(this.files)
      return () => {
        this.saved = held
      }
    }
  }

  static async open(options: DiskfsOpenOptions = {}): Promise<PinnedVolume> {
    const disk = new ControlledDisk()
    const driver = await DiskfsDriver.open(disk, {
      formatIfEmpty: true,
      autoGc: false,
      nodeCacheLimit: 0,
      dataCacheLimit: 0,
      ...options,
    })
    return new PinnedVolume(driver, disk)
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

  async write(name: string, bytes: Uint8Array, offset = 0): Promise<AppliedMutation> {
    const { ino, bytes: before } = this.file(name)
    const applied = await this.apply({
      kind: MutationKind.WRITE,
      inode: ino,
      offset: BigInt(offset),
      bytes,
      append: false,
    })
    const after = new Uint8Array(Math.max(before.byteLength, offset + bytes.byteLength))
    after.set(before)
    after.set(bytes, offset)
    this.files.set(name, { ino, bytes: after })
    return applied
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

  /** The rule itself: a waiting page that a pinned revision can reach is as it was. */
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

  async expectFiles(): Promise<void> {
    await expectHolds(this.driver, this.files)
  }

  /** What a crash now leaves behind is what the last commit to land saved. */
  async expectSaved(): Promise<void> {
    const crashed: FaultingMemoryDisk = this.disk.cloneAfterCrash()
    const again = await DiskfsDriver.open(crashed, { autoGc: false })
    await expectHolds(again, this.saved)
    await again.release()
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
