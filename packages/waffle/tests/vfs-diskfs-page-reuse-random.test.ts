import { expect, setDefaultTimeout, test } from "bun:test"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../vfs/shared/staged-publish.js"
import { BLOCK_SIZE } from "../vfs/index.js"
import {
  BAD_READ,
  expectInode,
  freshBytes,
  PinnedVolume,
  type StageCopy,
} from "./fixtures/pinned-volume.ts"
import { accepted, randomFrom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * Random changes, with revisions of every age pinned and released among them, commits that are held
 * back or refused, changes that fail halfway, stages and collections. Every read must match a plain
 * copy in memory, and a volume opened after a crash must hold what the last commit to land had.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const NAMES = Array.from({ length: 24 }, (_, index) => `file-${index}`)
const MAX_FILE_BLOCKS = 12
const MAX_PINS = 6
const MAX_STAGES = 2
const STEPS = 220
const SEEDS = Array.from({ length: 20 }, (_, seed) => seed + 1)

type OpenFile = Awaited<ReturnType<PinnedVolume["unlinkOpen"]>>

class RandomWork {
  /** What must have happened at least once over all steps, or the test proves too little. */
  readonly seen = {
    refusedCommits: 0,
    changesAfterRefusal: 0,
    failedChanges: 0,
    changesDuringCommit: 0,
    reclaimed: 0,
  }
  private readonly unlinked: OpenFile[] = []
  private readonly stages: StageCopy[] = []

  constructor(
    private readonly volume: PinnedVolume,
    private readonly random: (below: number) => number,
  ) {}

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

  private async create(): Promise<void> {
    const name = this.absent()
    if (name === undefined) return
    await this.volume.create(name)
    await this.volume.write(name, freshBytes(1 + this.random(MAX_FILE_BLOCKS * BLOCK_SIZE)))
  }

  private async write(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return this.create()
    const offset = this.random(this.volume.file(name).bytes.byteLength + 1)
    const room = MAX_FILE_BLOCKS * BLOCK_SIZE - offset
    if (room <= 0) return this.volume.truncate(name, offset >> 1)
    const length = 1 + this.random(Math.min(room, 4 * BLOCK_SIZE))
    await this.volume.write(name, freshBytes(length), offset)
  }

  private async truncate(): Promise<void> {
    const name = this.existing()
    if (name === undefined) return
    await this.volume.truncate(name, this.random(this.volume.file(name).bytes.byteLength + 1))
  }

  private async rename(): Promise<void> {
    const from = this.existing()
    const to = this.pick(NAMES)!
    if (from === undefined || from === to) return
    await this.volume.rename(from, to)
  }

  private async unlink(): Promise<void> {
    const name = this.existing()
    if (name !== undefined) await this.volume.unlink(name)
  }

  private async chmod(): Promise<void> {
    const name = this.existing()
    if (name !== undefined) await this.volume.chmod(name, 0o600 + this.random(0o100))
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

  private async pin(): Promise<void> {
    const name = this.existing()
    if (name === undefined || this.volume.pins.length === MAX_PINS) return this.unpin()
    await this.volume.pin(name)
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

  private async appendStage(): Promise<void> {
    if (this.stages.length < MAX_STAGES) this.stages.push(await this.volume.openStage())
    const blocks = 1 + this.random(STAGE_FLUSH_THRESHOLD_BLOCKS)
    await this.volume.appendStage(this.pick(this.stages)!, freshBytes(blocks * BLOCK_SIZE - 7))
  }

  private async endStage(): Promise<void> {
    const stage = this.stages.shift()
    if (!stage) return
    if (this.random(3) === 0) return this.volume.driver.abortFileStage(stage.handle)
    await this.volume.publishStage(stage, this.pick(NAMES)!)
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
      () => this.appendStage(),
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
    const root = this.volume.disk.holdRoot()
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
   * the volume may refuse those that need more, and the next commit saves them all.
   */
  private async refuse(work: () => Promise<unknown>): Promise<void> {
    const { disk } = this.volume
    disk.full = true
    if (!(await accepted(work()))) this.seen.refusedCommits++
    await this.tryChanges()
    disk.full = false
    await this.tryChanges()
    await this.volume.sync()
  }

  private async tryChanges(): Promise<void> {
    for (let left = this.random(4); left > 0; left--) {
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
  const volume = await PinnedVolume.open()
  const work = new RandomWork(volume, randomFrom(seed))
  for (let step = 0; step < STEPS; step++) {
    await work.step()
    if (step % 20 !== 0) continue
    await volume.expectFiles()
    await volume.expectSaved()
  }
  for (const count of Object.values(work.seen)) expect(count).toBeGreaterThan(0)

  await work.finish()
  await volume.expectFiles()
  await volume.sync()
  await volume.expectSaved()
  await volume.close()
})
