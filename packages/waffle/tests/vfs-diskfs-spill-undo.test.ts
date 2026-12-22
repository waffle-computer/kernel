import { describe, expect, setDefaultTimeout, test } from "bun:test"
import type { DiskfsOpenOptions } from "../vfs/diskfs/engine.js"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../vfs/shared/staged-publish.js"
import { BLOCK_SIZE, Errno, ROOT_CALLER } from "../vfs/index.js"
import {
  type CrashImage,
  freshBytes,
  ModelVolume,
  type StageCopy,
} from "./fixtures/model-volume.ts"
import { FULL } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A long append to a stage spills: it writes its blocks early and drops them from memory, along with
 * what earlier changes left unsaved. If it then fails, all that waited before it has to wait again.
 * Where only some of it does, a page can wait without the page above it. The volume then takes it for
 * garbage and gives its place away, although the tree still uses it.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** Enough files for a page above the leaves in the trees that every append changes. */
const FILES = 40
const APPEND = freshBytes(5 * STAGE_FLUSH_THRESHOLD_BLOCKS * BLOCK_SIZE)
/** Room for the first spill of the append, but not for the second. */
const ONE_SPILL = Math.floor(1.5 * STAGE_FLUSH_THRESHOLD_BLOCKS)

interface ChangedVolume {
  readonly volume: ModelVolume
  readonly stage: StageCopy
}

/** A program that runs keeps its own file pinned. */
const PROGRAM = "f1"

/** Saved files, unsaved changes to the newest one, and a stage that is still empty. */
async function changedVolume(
  running: boolean,
  options?: DiskfsOpenOptions,
): Promise<ChangedVolume> {
  const volume = await ModelVolume.open(options)
  for (let file = 0; file < FILES; file++) {
    await volume.create(`f${file}`)
    await volume.write(`f${file}`, freshBytes(4 * BLOCK_SIZE))
  }
  const stage = await volume.openStage()
  await volume.sync()
  if (running) await volume.pin(PROGRAM)
  await volume.write(`f${FILES - 1}`, freshBytes(8 * BLOCK_SIZE))
  volume.disk.batches = 0
  return { volume, stage }
}

/** Read a file `turns` turns of the microtask queue from now. Answers how far a change was by then. */
async function readBeside(volume: ModelVolume, turns: number) {
  const before = volume.waiting()
  for (let turn = 0; turn < turns; turn++) await undefined
  const { pendingBlocks } = volume.state
  const spilled = volume.disk.batches > 0
  const rewrote = Array.from(before).some(([pbn, bytes]) => pendingBlocks.get(pbn) !== bytes)
  const into = new Uint8Array(BLOCK_SIZE)
  await volume.driver.readRange(ROOT_CALLER, volume.file("f0").ino, 0n, into)
  expect(into).toEqual(volume.file("f0").bytes.slice(0, BLOCK_SIZE))
  return { spilled, rewrote }
}

/** What a program does after its copy failed. */
const cleanups = {
  "keeps its stage": async () => {},
  "gives up its stage": ({ volume, stage }: ChangedVolume) =>
    volume.driver.abortFileStage(stage.handle),
}

/** A save that is refused leaves its blocks waiting. The next one drops those that nothing names. */
async function refuseSave(volume: ModelVolume): Promise<void> {
  volume.disk.refusing = true
  await expect(volume.sync()).rejects.toThrow(FULL)
  volume.disk.refusing = false
}

/** Fail a copy while a read begins `turns` into it. Then clean up, save and check everything. */
async function failBeside(
  running: boolean,
  turns: number,
  cleanUp: (changed: ChangedVolume) => Promise<void>,
) {
  const changed = await changedVolume(running)
  const { volume, stage } = changed
  volume.disk.blocks = volume.disk.used + ONE_SPILL
  const append = volume.appendStage(stage, APPEND)
  const read = readBeside(volume, turns)
  await expect(append).rejects.toThrow(FULL)
  const progress = await read
  await cleanUp(changed)
  await refuseSave(volume)
  volume.disk.blocks = Number.POSITIVE_INFINITY
  await volume.sync()
  await volume.expectFiles()
  await volume.expectSaved()
  // New blocks go where the volume believes there is room.
  await volume.write(PROGRAM, freshBytes(8 * BLOCK_SIZE))
  await volume.sync()
  await volume.expectFiles()
  await volume.expectSaved()
  await volume.expectAllPinned()
  await volume.close()
  return progress
}

/** Ways for an append to fail after its first spill. */
const failures: Record<string, (running: boolean) => Promise<ChangedVolume>> = {
  "the site has no room": async (running) => {
    const changed = await changedVolume(running)
    changed.volume.disk.blocks = changed.volume.disk.used + ONE_SPILL
    return changed
  },
  "the volume reaches its limit": (running) => changedVolume(running, { maxBlocks: 550n }),
}

describe.each([
  ["no program runs", false],
  ["a program runs", true],
])("while %s", (_program, running) => {
  test.each(Object.entries(cleanups))(
    "a copy that runs out of room beside a read costs nothing else, and its program %s",
    async (_name, cleanUp) => {
      // The read begins at every turn until the first spill, so also between two pages of one path.
      let rewrites = 0
      for (let turns = 0; ; turns++) {
        const { spilled, rewrote } = await failBeside(running, turns, cleanUp)
        if (spilled) break
        if (rewrote) rewrites++
      }
      expect(rewrites).toBeGreaterThan(0)
    },
  )

  test.each(Object.entries(failures))(
    "what waited before a copy waits again after it failed because %s",
    async (_name, prepare) => {
      const { volume, stage } = await prepare(running)
      const before = volume.waiting()
      await expect(volume.appendStage(stage, APPEND)).rejects.toMatchObject({
        errno: Errno.ENOSPC,
      })
      expect(volume.disk.batches).toBeGreaterThan(0)
      expect(volume.waiting()).toEqual(before)
      await volume.close()
    },
  )

  test("a commit that lands during a failed copy stays saved, and what waited behind it waits again", async () => {
    const { volume, stage } = await changedVolume(running)
    const gate = volume.holdRoot()
    const saving = volume.sync()
    await gate.entered.promise
    await volume.write("f2", freshBytes(BLOCK_SIZE))
    const before = volume.waiting()
    expect(before.size).toBeGreaterThan(0)
    expect(volume.state.pendingBlocks.size).toBeGreaterThan(before.size)

    const { disk } = volume
    disk.blocks = disk.used + ONE_SPILL
    disk.onWrite = () => gate.release.resolve()
    await expect(volume.appendStage(stage, APPEND)).rejects.toThrow(FULL)
    disk.onWrite = undefined
    await saving
    expect(new Map(volume.state.pendingBlocks)).toEqual(new Map(before))

    await volume.expectSaved()
    disk.blocks = Number.POSITIVE_INFINITY
    await volume.sync()
    await volume.expectFiles()
    await volume.expectSaved()
    await volume.close()
  })

  test("a crash at any point of a failed copy and the saves after it leaves the last save", async () => {
    const { volume, stage } = await changedVolume(running)
    const { disk } = volume
    const images: CrashImage[] = []
    let writes = 0
    disk.onWrite = () => {
      if (writes++ % 8 === 0) images.push(...volume.crashImages())
    }
    disk.blocks = disk.used + ONE_SPILL
    await expect(volume.appendStage(stage, APPEND)).rejects.toThrow(FULL)
    images.push(...volume.crashImages())
    disk.refusing = true
    await expect(volume.sync()).rejects.toThrow(FULL)
    images.push(...volume.crashImages())
    disk.refusing = false
    disk.blocks = Number.POSITIVE_INFINITY
    await volume.sync()
    images.push(...volume.crashImages())
    await volume.appendStage(stage, APPEND)
    await volume.publishStage(stage, "copy")
    await volume.sync()
    images.push(...volume.crashImages())
    expect(images.length).toBeGreaterThan(100)
    await volume.expectSaved(images)
    await volume.expectFiles()
    await volume.close()
  })
})
