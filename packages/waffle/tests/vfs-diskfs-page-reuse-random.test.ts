import { expect, setDefaultTimeout, test } from "bun:test"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../vfs/shared/staged-publish.js"
import { BLOCK_SIZE } from "../vfs/index.js"
import type { DiskfsOpenOptions } from "../vfs/diskfs/engine.js"
import { INLINE_DATA_MAX_BYTES } from "../vfs/diskfs/codec.js"
import { LiveReads, type Read } from "./fixtures/live-reads.ts"
import {
  BAD_READ,
  expectInode,
  freshBytes,
  ModelVolume,
  type StageCopy,
} from "./fixtures/model-volume.ts"
import { accepted, noRoom, randomFrom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * Random changes, with revisions of every age pinned and released among them, commits that are held
 * back or refused, changes that fail halfway, copies that run out of room after several spills, and
 * collections. Programs read files and revisions while a change runs. Every read must match a plain
 * copy in memory, and a volume opened after a crash must hold what the last commit to land had.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const NAMES = Array.from({ length: 24 }, (_, index) => `file-${index}`)
const MAX_FILE_BLOCKS = 12
const MAX_PINS = 6
const MAX_STAGES = 2
const MAX_SPILLS = 5
const MAX_STAGE_BLOCKS = 6 * STAGE_FLUSH_THRESHOLD_BLOCKS
const STEPS = 220
const SEEDS = Array.from({ length: 20 }, (_, seed) => seed + 1)
const UNCACHED: DiskfsOpenOptions = { nodeCacheLimit: 0, dataCacheLimit: 0 }

type OpenFile = Awaited<ReturnType<ModelVolume["unlinkOpen"]>>

class RandomWork {
  /** What must have happened at least once over all steps, or the test proves too little. */
  readonly seen = {
    refusedCommits: 0,
    changesAfterRefusal: 0,
    failedChanges: 0,
    changesDuringCommit: 0,
    copiesFailedAfterSpill: 0,
    reclaimed: 0,
  }
  readonly live: LiveReads
  private readonly unlinked: OpenFile[] = []
  private readonly stages: StageCopy[] = []

  constructor(
    private readonly volume: ModelVolume,
    private readonly random: (below: number) => number,
  ) {
    this.live = new LiveReads(random)
  }

  private pick<T>(items: readonly T[]): T | undefined {
    return items[this.random(Math.max(1, items.length))]
  }

  /** Half of the time a file with a revision: only a change to that file can spoil what it reads. */
  private existing(): string | undefined {
    const { files, pins } = this.volume
    const names = Array.from(files.keys())
    if (this.random(2) === 0) return this.pick(names)
    const inodes = new Set(pins.map(({ revision }) => revision.inode))
    return this.pick(names.filter((name) => inodes.has(files.get(name)!.ino))) ?? this.pick(names)
  }

  private absent(): string | undefined {
    return this.pick(NAMES.filter((name) => !this.volume.files.has(name)))
  }

  /** Reads of every revision, and of the files not in `changing`. */
  private reads(changing: readonly string[]): Read[] {
    const { driver, files, pins } = this.volume
    const others = Array.from(files).filter(([name]) => !changing.includes(name))
    const ofFiles = others.map(
      ([, file]) =>
        () =>
          expectInode(driver, file),
    )
    return ofFiles.concat(pins.map((pin) => () => this.volume.expectPinned(pin)))
  }

  /** Make a change to the files `changing` while programs read everything else, and old revisions. */
  private async beside(change: () => Promise<unknown>, ...changing: string[]): Promise<void> {
    if (!(await this.live.beside(change, this.reads(changing)))) throw noRoom()
  }

  /** Some files are too small for blocks. A revision of one lists no page. */
  private async create(): Promise<void> {
    const name = this.absent()
    if (name === undefined) return
    const most = this.random(3) === 0 ? INLINE_DATA_MAX_BYTES : MAX_FILE_BLOCKS * BLOCK_SIZE
    await this.beside(() => this.volume.create(name), name)
    await this.beside(() => this.volume.write(name, freshBytes(1 + this.random(most))), name)
  }

  private async write(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return this.create()
    const offset = this.random(this.volume.file(name).bytes.byteLength + 1)
    const room = MAX_FILE_BLOCKS * BLOCK_SIZE - offset
    if (room <= 0) return this.beside(() => this.volume.truncate(name, offset >> 1), name)
    const length = 1 + this.random(Math.min(room, 4 * BLOCK_SIZE))
    await this.beside(() => this.volume.write(name, freshBytes(length), offset), name)
  }

  private async truncate(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    const size = this.random(this.volume.file(name).bytes.byteLength + 1)
    await this.beside(() => this.volume.truncate(name, size), name)
  }

  private async rename(): Promise<void> {
    const from = this.existing()
    const to = this.pick(NAMES)!
    if (from === undefined || from === to) return
    await this.beside(() => this.volume.rename(from, to), from, to)
  }

  private async unlink(): Promise<void> {
    const name = this.existing()
    if (name !== undefined) await this.beside(() => this.volume.unlink(name), name)
  }

  private async chmod(): Promise<void> {
    const name = this.existing()
    const mode = 0o600 + this.random(0o100)
    if (name !== undefined) await this.beside(() => this.volume.chmod(name, mode))
  }

  /** Unlink a file that is open, or close the one unlinked first. */
  private async unlinkOpen(): Promise<void> {
    const oldest = this.unlinked.shift()
    if (oldest) {
      await expectInode(this.volume.driver, oldest.file)
      return oldest.close()
    }
    const name = this.existing()
    if (name !== undefined) this.unlinked.push(await this.volume.unlinkOpen(name))
  }

  /** Often a small file is pinned right after, so that the newest revision lists no page. */
  private async pin(): Promise<void> {
    const name = this.existing()
    if (name === undefined || this.volume.pins.length >= MAX_PINS) return this.unpin()
    await this.volume.pin(name)
    const { files } = this.volume
    const small = Array.from(files.keys()).filter(
      (other) => files.get(other)!.bytes.byteLength <= INLINE_DATA_MAX_BYTES,
    )
    if (small.length > 0 && this.random(2) === 0) await this.volume.pin(this.pick(small)!)
  }

  /** Often the first read of the revision, long after it was pinned. */
  private async unpin(): Promise<void> {
    const pin = this.pick(this.volume.pins)
    if (!pin) return
    await this.volume.expectPinned(pin)
    this.volume.release(pin)
  }

  private async readPin(): Promise<void> {
    const pin = this.pick(this.volume.pins)
    if (pin) await this.volume.expectPinned(pin)
  }

  /** A stage with room for a long append. */
  private async openStage(): Promise<StageCopy> {
    const long = this.stages.find(({ bytes }) => bytes.byteLength > MAX_STAGE_BLOCKS * BLOCK_SIZE)
    if (long) await this.endStage(long)
    if (this.stages.length < MAX_STAGES) this.stages.push(await this.volume.openStage())
    return this.pick(this.stages)!
  }

  private async appendStage(stage: StageCopy, mostBlocks: number): Promise<void> {
    const bytes = freshBytes((1 + this.random(mostBlocks)) * BLOCK_SIZE - 7)
    await this.beside(() => this.volume.appendStage(stage, bytes))
  }

  private async endStage(stage = this.stages[0]): Promise<void> {
    if (!stage) return
    const name = this.pick(NAMES)!
    const ends = [
      () => this.volume.driver.abortFileStage(stage.handle),
      () => this.volume.publishStage(stage, name),
      () => this.volume.publishStage(stage, name),
    ]
    await this.beside(this.pick(ends)!, name)
    this.stages.splice(this.stages.indexOf(stage), 1)
  }

  private async change(): Promise<void> {
    const changes = [
      () => this.write(),
      () => this.write(),
      () => this.create(),
      () => this.chmod(),
      () => this.chmod(),
      () => this.truncate(),
      () => this.rename(),
      () => this.unlink(),
      () => this.unlinkOpen(),
      () => this.pin(),
      () => this.pin(),
      () => this.readPin(),
      () => this.unpin(),
      async () => this.appendStage(await this.openStage(), STAGE_FLUSH_THRESHOLD_BLOCKS),
      () => this.endStage(),
    ]
    await this.pick(changes)!()
    this.volume.expectReachablePagesUntouched()
    this.volume.expectWaitingCounted()
  }

  /** A read fails somewhere in a write, which then must not have happened. */
  private async failingWrite(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    const { disk } = this.volume
    disk.failReadIn = 1 + this.random(3)
    const offset = this.random(this.volume.file(name).bytes.byteLength + 1)
    const write = this.volume.write(name, freshBytes(1 + this.random(3 * BLOCK_SIZE)), offset)
    const failure = await write.then(
      () => undefined,
      (error: unknown) => error,
    )
    disk.failReadIn = 0
    if (failure === undefined) return
    expect(failure).toMatchObject({ message: BAD_READ })
    this.seen.failedChanges++
  }

  /** Changes and revisions made while a commit is on its way belong to the next one. */
  private async changeDuringCommit(): Promise<void> {
    await this.write()
    const root = this.volume.holdRoot()
    const saving = this.volume.sync()
    await root.entered.promise
    for (let left = 1 + this.random(6); left > 0; left--) {
      await this.change()
      this.seen.changesDuringCommit++
    }
    root.release.resolve()
    await saving
    await this.volume.expectSaved()
  }

  /**
   * A commit or collection finds no room. Changes go on before and after there is room again, though
   * the volume may refuse those that need more, and the next commit saves them all. Half of the time
   * nothing changes before that commit, so nothing repairs what a refusal or a failed copy broke.
   */
  private async refuse(work: () => Promise<unknown>): Promise<void> {
    const { disk } = this.volume
    const most = this.random(2) * 3
    disk.refusing = true
    if (!(await accepted(work()))) this.seen.refusedCommits++
    await this.tryChanges(most)
    disk.refusing = false
    await this.tryChanges(most)
    await this.volume.sync()
  }

  /**
   * A copy goes on with a long append, on a site with room for a few of its spills. What it appended
   * before still waits, so the long append changes pages in place, and then drops them.
   */
  private async copyWithoutRoom(): Promise<void> {
    const stage = await this.openStage()
    await this.write()
    await this.appendStage(stage, 20)
    const { disk } = this.volume
    disk.blocks = disk.used + this.random(3 * STAGE_FLUSH_THRESHOLD_BLOCKS)
    const { batches } = disk
    const done = await accepted(this.appendStage(stage, MAX_SPILLS * STAGE_FLUSH_THRESHOLD_BLOCKS))
    disk.blocks = Number.POSITIVE_INFINITY
    if (!done && disk.batches - batches > 1) this.seen.copiesFailedAfterSpill++
    this.volume.expectReachablePagesUntouched()
    this.volume.expectWaitingCounted()
    await this.refuse(() => this.volume.sync())
  }

  private async tryChanges(most: number): Promise<void> {
    for (let left = this.random(most + 1); left > 0; left--) {
      if (await accepted(this.change())) this.seen.changesAfterRefusal++
    }
  }

  /**
   * Save twice, so that both saved roots are the newest one, free every block that they and the
   * revisions don't name, and write new files over those. A block that a revision still reads, but
   * the collection missed, holds other bytes after that.
   */
  private async collect(): Promise<void> {
    await this.volume.driver.rotateFallbackSlot()
    await this.volume.driver.rotateFallbackSlot()
    const { blocksReclaimed } = await this.volume.driver.collectGarbage()
    this.seen.reclaimed += Number(blocksReclaimed)
    await this.create()
    await this.create()
    await this.volume.sync()
  }

  async step(): Promise<void> {
    const kinds = [
      () => this.volume.sync(),
      () => this.failingWrite(),
      () => this.failingWrite(),
      () => this.changeDuringCommit(),
      () => this.refuse(() => this.volume.sync()),
      () => this.refuse(() => this.volume.driver.collectGarbage()),
      () => this.copyWithoutRoom(),
      () => this.copyWithoutRoom(),
      () => this.copyWithoutRoom(),
      () => this.collect(),
    ]
    await (this.random(3) === 0 ? this.pick(kinds)! : () => this.change())()
    this.volume.expectReachablePagesUntouched()
    this.volume.expectWaitingCounted()
  }

  async finish(): Promise<void> {
    for (const { file, close } of this.unlinked.splice(0)) {
      await expectInode(this.volume.driver, file)
      close()
    }
    for (const { handle } of this.stages.splice(0)) await this.volume.driver.abortFileStage(handle)
    while (this.volume.pins.length > 0) {
      await this.volume.expectAllPinned()
      await this.unpin()
      await this.collect()
    }
  }
}

test.each(SEEDS)("old revisions read the same through random changes: seed %d", async (seed) => {
  // Without caches any change may wait for the disk, and fail there. With them, a read takes so few
  // turns that many of them begin and end within one change.
  const cached = seed % 2 === 0
  const volume = await ModelVolume.open(cached ? {} : UNCACHED)
  const work = new RandomWork(volume, randomFrom(seed))
  for (let step = 0; step < STEPS; step++) {
    await work.step()
    if (step % 20 !== 0) continue
    await volume.expectFiles()
    await volume.expectSaved()
  }
  const { failedChanges, ...always } = work.seen
  if (!cached) expect(failedChanges).toBeGreaterThan(0)
  for (const count of Object.values(always)) expect(count).toBeGreaterThan(0)
  expect(work.live.count).toBeGreaterThan(0)

  await work.finish()
  await volume.expectFiles()
  await volume.sync()
  await volume.expectSaved()
  await volume.close()
})
