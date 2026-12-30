/** Erasing a volume: only one that no start can open, and never because of a device that fails. */
import { afterAll, expect, setDefaultTimeout, test } from "bun:test"
import { eraseVolume } from "../../../../kernel/page/disk-erase.ts"
import { openOwn, openThere } from "../../../../kernel/page/disk-open.ts"
import { Busy } from "../../../../kernel/page/disk-messages.ts"
import { DiskRefusal, troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { SiteCleared } from "../../../../store/disk/disk-file.ts"
import { SiteSign } from "../../../../store/disk/site-sign.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FILE } from "../../../store/fake-storage.ts"
import { PlayedDatabases } from "../../../store/disk/played-databases.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import {
  blocksInUse,
  CORRUPT,
  damagedAt,
  DONE,
  HANDOFF_MS,
  imageOf,
  PAGE,
  programsOf,
  put,
  said,
  Site,
  start,
  usedVolume,
} from "./used-volume.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

/** Only for a start that never ends. These tests start a volume a few hundred times, which takes seconds on a busy computer. */
const HANG_MS = 120_000
const OLDER = "UNSUPPORTED_FORMAT"
setDefaultTimeout(HANG_MS)

/** So many that their names and those of the files take several blocks. */
const PROGRAMS = 150
const FILES = 300
const IMAGE = imageOf(Array.from({ length: PROGRAMS }, (_, i) => `/usr/bin/program${i}`))
const USED = await usedVolume(IMAGE, (programs) => {
  for (let i = 0; i < FILES; i++) put(programs, `/work/file${i}`)
})
const inUse = blocksInUse(USED)

/** Places in the volume without which nothing starts: some for the mount, others for whoever looks for names. */
const VITAL: number[] = []
for (const at of inUse)
  if ((await said(start(damagedAt(USED, at), IMAGE))) === CORRUPT) VITAL.push(at)

test("wherever a volume is damaged, a start that fails says so, and only such a volume is erased", async () => {
  expect(VITAL.length).toBeGreaterThan(4)
  const outcomes = new Set<string>()
  for (const at of inUse) {
    const started = await said(start(damagedAt(USED, at), IMAGE))
    const site = new Site(damagedAt(USED, at))
    const erased = await site.erase(IMAGE)
    outcomes.add(`${started}, ${erased}, ${site.files.size} left`)
  }
  expect(Array.from(outcomes).toSorted()).toEqual([
    "CORRUPT_DISK, done, 0 left",
    "done, EINVAL, 1 left",
  ])
})

/** The same bytes on a device that fails at some reads. */
class FailingFile extends MemoryFile {
  /** Where each read began. */
  readonly reads: number[] = []
  constructor(
    from: MemoryFile,
    private readonly fails: Failure,
  ) {
    super(from)
  }
  override read(into: Uint8Array, options: { at: number }): number {
    if (this.fails(this.reads.push(options.at) - 1, options.at)) throw new Error("the device fails")
    return super.read(into, options)
  }
}
type Failure = (read: number, at: number) => boolean
const MOST_READS = 2000
/** At one read, at all from there on, and wherever a read begins, each time. */
const failuresOf = (reads: readonly number[]): Failure[] =>
  reads
    .flatMap((_, n): Failure[] => [(read) => read === n, (read) => read >= n])
    .concat(
      Array.from(
        new Set(reads),
        (bad): Failure =>
          (_, at) =>
            at === bad,
      ),
    )

/** So many volumes at a time. A start looks again after a pause, so most of the time nobody here computes. */
const AT_ONCE = 16
async function eachOf<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
  const left = all.values()
  const next = async (): Promise<void> => {
    for (const one of left) await work(one)
  }
  await Promise.all(Array.from({ length: AT_ONCE }, next))
}
test("after a read that failed no volume is damaged for a start, and none is erased", async () => {
  const [starts, erasures] = [new Set<string>(), new Set<string>()]
  for (const from of [USED].concat(VITAL.map((at) => damagedAt(USED, at)))) {
    const whole = new FailingFile(from, () => false)
    await said(start(whole, IMAGE))
    expect(whole.reads.length).toBeLessThan(MOST_READS)
    await eachOf(failuresOf(whole.reads), async (fails) => {
      starts.add(await said(start(new FailingFile(from, fails), IMAGE)))
      const site = new Site(new FailingFile(from, fails))
      erasures.add(await site.erase(IMAGE))
      expect(site.files.size).toBe(1)
    })
  }
  expect(starts).not.toContain(CORRUPT)
  expect(Array.from(erasures).toSorted()).toEqual(["EINVAL", "EIO"])
})

test("a volume that stays has the same bytes and the same length, also one that is empty or cut off", async () => {
  const cut = new MemoryFile(USED)
  cut.truncate(USED.getSize() - PAGE)
  for (const from of [USED, new MemoryFile(), cut]) {
    const file = new MemoryFile(from)
    const { flushes } = file
    expect(await new Site(file).erase(IMAGE)).toBe("EINVAL")
    expect(file.getSize()).toBe(from.getSize())
    expect(Buffer.compare(file.data, from.data)).toBe(0)
    expect(file.flushes).toBe(flushes)
  }
})

test("a volume that isn't there is not made", async () => {
  const site = new Site()
  expect(await site.erase(IMAGE)).toBe(DONE)
  expect(site.files.size).toBe(0)
  expect(site.calls).not.toContain("create")
})

test("a workspace of an older version is not erased, and a start and an erasure say the same of it", async () => {
  const site = new Site()
  site.folders = { "waffle-disks": { one: { meta: FILE, e0: FILE } } }
  const lock = {
    take: () => Promise.resolve(() => Promise.resolve()),
    isTaken: () => Promise.resolve(false),
    isLeft: () => Promise.resolve(false),
    tellFile: () => Promise.resolve(),
    answered: () => Bun.sleep(0),
  }
  const patience = { onBusy: Busy.Error, reloadGraceMs: 0, handoffTimeoutMs: HANDOFF_MS }
  const starting = openOwn()("one", patience, () => {}, lock, site)
  expect([await said(starting), await site.erase(IMAGE)]).toEqual([OLDER, OLDER])
  expect(site.calls).not.toContain("remove")
  expect(site.calls).not.toContain("create")
})

test("when the site is cleared before the volume is deleted, what the next tab has stays", async () => {
  const site = new Site(damagedAt(USED, VITAL[0]!))
  const handle = site.handle.bind(site)
  site.handle = (name) => {
    const file = handle(name)
    const close = (): void => {
      file.close()
      site.site++
      site.files = new Map([["one.5678", new MemoryFile(USED)]])
    }
    return { ...file, close }
  }
  expect(await site.erase(IMAGE)).toBe("OWNER_LOST")
  expect(Array.from(site.files.keys())).toEqual(["one.5678"])
  expect(site.calls).not.toContain("remove")
  expect(troubleOf(new SiteCleared())).toMatchObject({ code: "OWNER_LOST" })
})

test("when the site is cleared while a damaged volume is read, its file is neither closed nor deleted", async () => {
  const databases = new PlayedDatabases()
  const site = new Site(damagedAt(USED, VITAL[0]!))
  const handle = site.handle.bind(site)
  let closes = 0
  site.handle = (name) => {
    const file = handle(name)
    const read = (...given: Parameters<typeof file.read>): number => {
      databases.clears()
      return file.read(...given)
    }
    return { ...file, read, close: () => void closes++ }
  }
  expect(await site.erase(IMAGE, { sign: SiteSign.find(databases) })).toBe("OWNER_LOST")
  expect([closes, site.files.size]).toEqual([0, 1])
  expect(site.calls).not.toContain("remove")
})

test("a volume that somebody has is busy, and is not opened", async () => {
  const lock = {
    take: (signal: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      ),
    isTaken: () => Promise.resolve(true),
    isLeft: () => Promise.resolve(false),
    tellFile: () => Promise.resolve(),
    answered: () => Bun.sleep(0),
  }
  const site = new Site(damagedAt(USED, VITAL[0]!))
  const erasing = eraseVolume("one", programsOf(IMAGE), HANDOFF_MS, (name, patience, tellStage) =>
    openThere()(name, patience, tellStage, lock, site),
  )
  const error = await erasing.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(DiskRefusal)
  expect((error as DiskRefusal).trouble).toMatchObject({ errno: Errno.EBUSY })
  expect(site.opened).toBe(0)
  expect(site.files.size).toBe(1)
})
