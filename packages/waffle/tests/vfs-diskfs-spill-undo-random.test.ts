import { expect, setDefaultTimeout, test } from "bun:test"
import type { DiskfsOpenOptions } from "../vfs/diskfs/engine.js"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../vfs/shared/staged-publish.js"
import { BLOCK_SIZE } from "../vfs/index.js"
import {
  type CrashImage,
  expectInode,
  freshBytes,
  ModelVolume,
  type StageCopy,
} from "./fixtures/model-volume.ts"
import { accepted, randomFrom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * Random changes on a site with little room left, or a volume near its limit. Among them are copies
 * that spill several times, and programs read other files while any of them runs. Every read must
 * match a plain copy in memory, and a crash at any point must leave what the last commit to land
 * saved. A failure names its seed. To repeat it, leave only that one in `SEEDS`.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const SEEDS = Array.from({ length: 20 }, (_, seed) => seed + 1)
const STEPS = 400
const FILES = 48
const MAX_FILE_BLOCKS = 6
const MAX_STAGES = 2
const MAX_SPILLS = 5
const MAX_STAGE_BLOCKS = 6 * STAGE_FLUSH_THRESHOLD_BLOCKS
/** Some programs wait between two reads, for this many turns of the microtask queue at most. */
const REST_TURNS = 20
const HOUR_MS = 3_600_000

/** Without and with room held back, and with a limit that the changes reach. */
const VOLUMES: readonly { readonly options: DiskfsOpenOptions; readonly reserving: boolean }[] = [
  { options: {}, reserving: false },
  { options: { nodeCacheLimit: 0, dataCacheLimit: 0 }, reserving: false },
  { options: { maxBlocks: 1_500n }, reserving: false },
  { options: { autoGc: { idleMs: HOUR_MS } }, reserving: true },
]

class RandomCopies {
  /** What must have happened at least once over all steps, or the test proves too little. */
  readonly seen = {
    reads: 0,
    longCopies: 0,
    copiesFailedAfterSpill: 0,
    refusedSaves: 0,
    reclaimed: 0,
  }
  private readonly stages: StageCopy[] = []

  constructor(
    private readonly volume: ModelVolume,
    private readonly random: (below: number) => number,
  ) {}

  private pick<T>(items: readonly T[]): T | undefined {
    return items[this.random(Math.max(1, items.length))]
  }

  private existing(): string | undefined {
    return this.pick(Array.from(this.volume.files.keys()))
  }

  private bytes(blocks: number): Uint8Array {
    return freshBytes((1 + this.random(blocks)) * BLOCK_SIZE - this.random(2) * 7)
  }

  /** Read files other than `changing` until the change beside it is over. */
  private async readUntil(over: () => boolean, changing: string | undefined): Promise<void> {
    const names = Array.from(this.volume.files.keys()).filter((name) => name !== changing)
    const rest = 1 + this.random(2) * REST_TURNS
    while (names.length > 0) {
      for (let turn = this.random(rest); turn > 0; turn--) await undefined
      if (over()) return
      await expectInode(this.volume.driver, this.volume.file(this.pick(names)!))
      this.seen.reads++
    }
  }

  /** Whether `change` was accepted. Two programs read files other than `changing` beside it, or fewer. */
  private async beside(change: () => Promise<void>, changing?: string): Promise<boolean> {
    let over = false
    const changed = accepted(change()).finally(() => {
      over = true
    })
    const reads = Array.from({ length: this.random(3) }, () => this.readUntil(() => over, changing))
    const [done] = await Promise.all([changed, ...reads])
    return done
  }

  async create(): Promise<void> {
    const name = `f${this.random(FILES)}`
    if (this.volume.files.has(name)) return this.write(name)
    await this.beside(() => this.volume.create(name), name)
    if (this.volume.files.has(name)) await this.write(name)
  }

  private async write(name = this.existing()): Promise<void> {
    if (name === undefined) return
    const offset = this.random(2) * BLOCK_SIZE
    const bytes = this.bytes(MAX_FILE_BLOCKS - 1)
    await this.beside(() => this.volume.write(name, bytes, offset), name)
  }

  private async unlink(): Promise<void> {
    const name = this.existing()
    if (name !== undefined) await this.beside(() => this.volume.unlink(name), name)
  }

  private async copy(spills: number): Promise<void> {
    if (this.stages.length < MAX_STAGES) {
      await this.beside(async () => void this.stages.push(await this.volume.openStage()))
    }
    const stage = this.pick(this.stages)
    if (!stage || stage.bytes.byteLength > MAX_STAGE_BLOCKS * BLOCK_SIZE) return this.endStage()
    await this.write()
    const { disk } = this.volume
    const batches = disk.batches
    const bytes = this.bytes(spills * STAGE_FLUSH_THRESHOLD_BLOCKS)
    const done = await this.beside(() => this.volume.appendStage(stage, bytes))
    const spilled = disk.batches - batches
    if (done && spilled > 1) this.seen.longCopies++
    if (done || spilled < 2) return
    this.seen.copiesFailedAfterSpill++
    // Often a save follows at once, on a site that is as full as before.
    if (this.random(4) > 0) await this.refusedSync()
  }

  private async endStage(): Promise<void> {
    const stage = this.stages[0]
    if (!stage) return
    if (this.random(2) === 0) {
      await this.beside(() => this.volume.driver.abortFileStage(stage.handle))
      this.stages.shift()
      return
    }
    const name = `f${this.random(FILES)}`
    if (await this.beside(() => this.volume.publishStage(stage, name), name)) this.stages.shift()
  }

  private async sync(): Promise<void> {
    if (!(await this.beside(() => this.volume.sync()))) this.seen.refusedSaves++
  }

  /** Others took the room when the volume saves. Later they may have given it back. */
  private async refusedSync(): Promise<void> {
    const { disk } = this.volume
    disk.refusing = true
    await this.sync()
    disk.refusing = false
    if (this.random(2) === 0) await this.write()
  }

  /** Save twice, so that no saved root names what was deleted, and free all of that. */
  private async collect(): Promise<void> {
    const { driver } = this.volume
    const collected = async () => {
      await driver.rotateFallbackSlot()
      await driver.rotateFallbackSlot()
      this.seen.reclaimed += Number((await driver.collectGarbage()).blocksReclaimed)
    }
    await this.beside(collected)
  }

  /** Leave the site with room for a few spills, or for hardly anything. */
  private squeeze(): void {
    const { disk } = this.volume
    disk.blocks = disk.used + this.random(3 * STAGE_FLUSH_THRESHOLD_BLOCKS)
  }

  async step(): Promise<void> {
    const kinds = [
      () => this.write(),
      () => this.write(),
      () => this.create(),
      () => this.create(),
      () => this.unlink(),
      () => this.copy(1),
      () => this.copy(MAX_SPILLS),
      () => this.copy(MAX_SPILLS),
      () => this.endStage(),
      () => this.sync(),
      () => this.refusedSync(),
      () => this.collect(),
    ]
    if (this.random(4) === 0) this.squeeze()
    await this.pick(kinds)!()
  }

  /** The room is back: everything can be saved, also what the copies hold. */
  async finish(): Promise<void> {
    this.volume.disk.blocks = Number.POSITIVE_INFINITY
    await this.volume.sync()
    // At its limit, a volume may have no blocks left to take the record of a stage out.
    for (const { handle } of this.stages.splice(0)) {
      await accepted(this.volume.driver.abortFileStage(handle))
    }
    await this.volume.sync()
  }
}

/** Keep what a crash leaves at a few random writes, until `take` collects it. */
function crashNowAndThen(volume: ModelVolume, random: (below: number) => number) {
  const images: CrashImage[] = []
  volume.disk.onWrite = () => {
    if (random(400) === 0) images.push(...volume.crashImages())
  }
  return { take: () => images.splice(0) }
}

test.each(SEEDS)("copies that fail after a spill cost nothing else: seed %d", async (seed) => {
  const random = randomFrom(seed)
  const { options, reserving } = VOLUMES[seed % VOLUMES.length]!
  const volume = await ModelVolume.open(options, reserving)
  const work = new RandomCopies(volume, random)
  for (let file = 0; file < FILES; file++) await work.create()
  await volume.sync()

  const crashes = crashNowAndThen(volume, randomFrom(seed + 1_000))
  for (let step = 0; step < STEPS; step++) {
    await work.step()
    if (step % 15 !== 0) continue
    await volume.expectFiles()
    await volume.expectSaved()
    await volume.expectSaved(crashes.take())
  }
  for (const count of Object.values(work.seen)) expect(count).toBeGreaterThan(0)

  await work.finish()
  await volume.expectFiles()
  await volume.expectSaved()
  await volume.expectSaved(crashes.take())
  await volume.close()
})
