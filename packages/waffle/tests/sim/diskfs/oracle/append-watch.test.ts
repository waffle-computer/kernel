import { expect, test } from "bun:test"
import { ROOT_CALLER } from "../../../../vfs/types.js"
import { AppendWatch } from "./append-watch.js"
import { IMMEDIATE_STEPS } from "./disk-steps.js"
import { TestVolume } from "./harness.js"
import { DiskHistory } from "./history.js"
import { LiveReads } from "./live-reads.js"
import { SiteRoom } from "./site-room.js"
import { StepDisk } from "./step-disk.js"
import { DiskWitness } from "./witnesses.js"

const ONE_SPILL = new Uint8Array(270_000)
const TWO_SPILLS = new Uint8Array(600_000)
/** More turns than any append takes. */
const LATE = 100_000

/** A volume with one file, on a site that then has room for `left` blocks more. */
async function watchedVolume(left: number) {
  const history = new DiskHistory()
  const site = new SiteRoom(10_000)
  const disk = new StepDisk(IMMEDIATE_STEPS, { ...history.diskEvents, site })
  const target = await TestVolume.open(disk, history)
  const file = await target.create("a")
  await target.volume.sync()
  site.leave(left)
  const reached: DiskWitness[] = []
  const { volume } = target
  const watch = new AppendWatch(volume, disk, (state) => reached.push(state))
  const reads = new LiveReads(volume, disk, () => watch.noteRead())
  const stage = await volume.openFileStage()
  return { volume, file, reached, watch, reads, stage }
}

test("an append that writes early twice is told from one that does so once", async () => {
  const { reached, watch, stage } = await watchedVolume(1_000)
  await watch.append(stage, ONE_SPILL)
  expect(reached).toEqual([])
  await watch.append(stage, TWO_SPILLS)
  expect(reached).toEqual([DiskWitness.SPILLED_TWICE])
})

test("an append that finds no room is told by whether it had written some of its blocks", async () => {
  const none = await watchedVolume(0)
  await expect(none.watch.append(none.stage, TWO_SPILLS)).rejects.toThrow("quota")
  expect(none.reached).toEqual([])
  const some = await watchedVolume(100)
  await expect(some.watch.append(some.stage, TWO_SPILLS)).rejects.toThrow("quota")
  expect(some.reached).toEqual([DiskWitness.FAILED_AFTER_SPILL])
})

test("an append behind another request is not judged by what that one wrote", async () => {
  const { volume, reached, watch, stage } = await watchedVolume(1_000)
  const other = await volume.openFileStage()
  const before = volume.appendFileStage(other, TWO_SPILLS)
  await watch.append(stage, ONE_SPILL)
  await before
  expect(reached).toEqual([])
})

test("only a read that begins inside an append, before its first write, counts", async () => {
  const seen: number[] = []
  for (const first of [0, 75, LATE]) {
    const { file, reached, watch, reads, stage } = await watchedVolume(1_000)
    await reads.readBeside(() => watch.append(stage, ONE_SPILL), [file], [{ first, pause: LATE }])
    if (reached.includes(DiskWitness.READ_BEFORE_SPILL)) seen.push(first)
  }
  expect(seen).toEqual([0, 75])
})

test("a program that reads beside a change stops with it", async () => {
  const { volume, file, reads } = await watchedVolume(1_000)
  await expect(
    reads.readBeside(
      () => Promise.reject(new Error("refused")),
      [file],
      [{ first: LATE, pause: 0 }],
    ),
  ).rejects.toThrow("refused")
  const { inode } = await reads.readBeside(
    async () => ({ inode: await volume.driver.getattr(ROOT_CALLER, file) }),
    [file],
    [{ first: 0, pause: 0 }],
  )
  expect(inode.ino).toBe(file)
  expect(volume.history.violations).toEqual([])
})
