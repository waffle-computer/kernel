import { expect, test } from "bun:test"
import { VfsErrnoError, Errno } from "../../../../vfs/errno.js"
import { MutationKind } from "../../../../vfs/types.js"
import { DiskFaultKind, DiskStepKind } from "./disk-steps.js"
import { nameOf, TestVolume } from "./harness.js"
import { LiveReads } from "./live-reads.js"
import { DiskProperty } from "./properties.js"
import { checkQuietVolume } from "./quiet-volume.js"
import { SiteRoom } from "./site-room.js"

const ROOT = 1n
const LARGE = new Uint8Array(9000)

async function volumeWithFile() {
  const target = await TestVolume.format()
  const file = await target.create("a")
  await target.write(file, LARGE.fill(1))
  const reads = new LiveReads(target.volume, target.disk)
  const broken = () => target.history.violations.map(({ property }) => property)
  return { target, file, reads, broken }
}

test("reads beside a write show the file before or after it", async () => {
  const { target, file, reads, broken } = await volumeWithFile()
  const write = target.write(file, new Uint8Array(9000).fill(2))
  await Promise.all([write, reads.readFile(file), reads.listDirectory(ROOT)])
  await reads.readFile(file)
  expect(broken()).toEqual([])
})

test("bytes a file never held are found", async () => {
  const { target, file, reads, broken } = await volumeWithFile()
  target.driver.readRange = async (_caller, _ino, _offset, into) => {
    into.fill(1, 0, LARGE.byteLength)
    into[5000] = 9
    return LARGE.byteLength
  }
  await reads.readFile(file)
  expect(broken()).toEqual([DiskProperty.LIVE_READS])
})

test("a read that fails without a failing disk is found", async () => {
  const { target, file, reads, broken } = await volumeWithFile()
  target.driver.readRange = async () => {
    throw new VfsErrnoError(Errno.EIO, "damaged")
  }
  await reads.readFile(file)
  expect(broken()).toEqual([DiskProperty.LIVE_READS])
})

test("a listing without a name the directory has is found", async () => {
  const { target, reads, broken } = await volumeWithFile()
  target.driver.readDirectory = async () => ({ entries: [], done: true, nextCursor: undefined })
  await reads.listDirectory(ROOT)
  expect(broken()).toEqual([DiskProperty.LIVE_READS])
})

test("a pinned file keeps its bytes while the volume goes on, and a changed one is found", async () => {
  const { target, file, reads, broken } = await volumeWithFile()
  await reads.pin(file)
  await target.write(file, new Uint8Array(9000).fill(2))
  await target.volume.sync()
  await reads.readPinned(0)
  expect(broken()).toEqual([])
  target.driver.readPages = async () => [LARGE.slice(0, 4096), LARGE.slice(0, 4096).fill(7)]
  await reads.readAllPinned()
  expect(broken()).toEqual([DiskProperty.LIVE_READS])
})

test("a volume whose disk is lost shows its last saved state", async () => {
  let isLost = false
  const target = await TestVolume.format({
    before: async ({ kind }) =>
      isLost && kind === DiskStepKind.WRITE ? DiskFaultKind.LOST : undefined,
    reply: async () => {},
  })
  await target.create("saved")
  await target.volume.sync()
  await target.create("unsaved")
  expect(await checkQuietVolume(target.volume, target.disk)).toEqual([])
  isLost = true
  await expect(target.volume.sync()).rejects.toThrow()
  expect(await checkQuietVolume(target.volume, target.disk)).toEqual([])
  target.driver.currentMutationSeq = () => 2n
  const [found] = await checkQuietVolume(target.volume, target.disk)
  expect(found?.property).toBe(DiskProperty.LIVE_READS)
})

test("a synchronous write is promised, and a receipt that leaves it out is found", async () => {
  const { target, file } = await volumeWithFile()
  const write = { kind: MutationKind.WRITE, inode: file, offset: 0n, append: false } as const
  const saved = await target.volume.sync()
  const { mutationSeq, writeWatermark } = await target.volume.apply({
    ...write,
    bytes: new Uint8Array([1]),
  })
  target.driver.sync = async () => saved
  await target.volume.sync(writeWatermark)
  expect(target.history.violations.map(({ property }) => property)).toEqual([
    DiskProperty.SYNC_COVERAGE,
  ])
  expect(target.history.durabilityClaim().throughMutation).toBe(mutationSeq)
})

test("an operation asked again has to answer the same", async () => {
  const { target } = await volumeWithFile()
  const install = () =>
    target.volume.commitCompleteFile(LARGE, ROOT, nameOf("b"), { opId: "again" })
  await install()
  await install()
  expect(target.history.violations).toEqual([])
  const commit = target.driver.commitCompleteFile.bind(target.driver)
  target.driver.commitCompleteFile = async (...args) => {
    const result = await commit(...args)
    return { ...result, mutationSeq: result.mutationSeq + 1n }
  }
  await install()
  expect(target.history.violations.map(({ property }) => property)).toEqual([DiskProperty.REPLIES])
})

test("an operation asked again must not name a commit that has yet to land", async () => {
  const { target } = await volumeWithFile()
  const options = { opId: "again", durable: false }
  const install = () => target.volume.commitCompleteFile(LARGE, ROOT, nameOf("b"), options)
  await install()
  const commit = target.driver.commitCompleteFile.bind(target.driver)
  target.driver.commitCompleteFile = async (...args) => {
    const result = await commit(...args)
    const next = target.driver.currentCommitSequence + 1n
    return { ...result, receipt: { ...result.receipt, commit: next } }
  }
  await install()
  expect(target.history.violations.map(({ property }) => property)).toEqual([DiskProperty.REPLIES])
})

test("a volume whose disk goes away while nobody uses it shows its last saved state", async () => {
  const target = await TestVolume.format()
  await target.create("saved")
  await target.volume.sync()
  await target.create("unsaved")
  target.disk.lose()
  expect(await checkQuietVolume(target.volume, target.disk)).toEqual([])
  target.driver.currentMutationSeq = () => 2n
  const [found] = await checkQuietVolume(target.volume, target.disk)
  expect(found?.property).toBe(DiskProperty.LIVE_READS)
})

test("a site gives out no more blocks than its quota, and takes back what it is given", () => {
  const site = new SiteRoom(10)
  site.reach(0, 6)
  site.storeElsewhere(100)
  expect(() => site.reach(0, 7)).toThrow("quota")
  site.remove(0)
  site.reach(1, 6)
  expect(site.lengthsOf([0, 1])).toEqual([0, 6])
  const next = SiteRoom.copyOf(site)
  expect(() => next.reach(2, 1)).toThrow("quota")
})
