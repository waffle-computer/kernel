/** Erasing a volume: only one that no start can open, and never because of a device that fails. */
import { expect, test } from "bun:test"
import { eraseVolume } from "../../../../kernel/page/disk-erase.ts"
import { mountVolume } from "../../../../kernel/page/disk-mount.ts"
import { openThere } from "../../../../kernel/page/disk-open.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { DiskRefusal, troubleOf } from "../../../../kernel/page/disk-trouble.ts"
import { installNow, SystemImage } from "../../../../kernel/late/system-image.ts"
import { SiteCleared, VolumeFile } from "../../../../store/disk/disk-file.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { FakeStorage } from "../../../store/fake-storage.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { DISK_OWNER, Files, kernelLayout, newMemory, SOURCE_WORDS } from "../../core.ts"

const AT = kernelLayout({ pages: 512, processes: 32 })
const PAGE = 4096
const DISK = DISK_OWNER + 1
const HANDOFF_MS = 100
/** So many that their names and those of the files take several blocks. */
const PROGRAMS = 150
const FILES = 300
const IMAGE = new SystemImage({
  entries: Array.from({ length: PROGRAMS }, (_, i) => ({
    name: `program${i}`,
    source: new Int32Array(SOURCE_WORDS).fill(i + 1),
    paths: [`/usr/bin/program${i}`],
    at: i,
    size: 1,
  })),
  bytes: new SharedArrayBuffer(PROGRAMS),
})
const kept = (path: string): Uint8Array => new TextEncoder().encode(`contents of ${path}`)

/** A volume that was used for a while, so that most of its names are in the tree and not in the log. */
function usedVolume(): MemoryFile {
  const file = new MemoryFile()
  const memory = newMemory(AT)
  const disk = openVolume(memory, AT, DISK, file)
  const files = new Files(memory, AT, 1)
  files.loader = disk.loader
  files.onSync = () => disk.commit()
  installNow(files, IMAGE)
  for (let i = 0; i < FILES; i++) files.putNow(`/work/file${i}`, kept(`file${i}`))
  files.sync()
  disk.checkpointAt = 1
  for (let i = 0; i < 6; i++) {
    files.putNow(`/work/last${i}`, kept(`last${i}`))
    files.sync()
    while (disk.step());
  }
  expect(disk.checkpoints).toBeGreaterThan(0)
  return new MemoryFile(file)
}
const USED = usedVolume()
const bytesOf = (file: MemoryFile, at: number): Uint8Array => {
  const page = new Uint8Array(PAGE)
  file.read(page, { at })
  return page
}
const inUse = Array.from({ length: USED.getSize() / PAGE }, (_, block) => block * PAGE).filter(
  (at) => bytesOf(USED, at).some((byte) => byte !== 0),
)
function damagedAt(at: number): MemoryFile {
  const file = new MemoryFile(USED)
  file.write(
    bytesOf(USED, at).map((byte) => byte ^ 0x55),
    { at },
  )
  return file
}

/** A site with this volume, and a runtime's disk Worker or one that erases on it. */
class Site extends FakeStorage {
  constructor(file?: MemoryFile) {
    super()
    if (file) this.files.set("one.1234", file)
  }
  erase(): Promise<string> {
    const lock = {
      take: () => Promise.resolve(() => Promise.resolve()),
      isTaken: () => Promise.resolve(false),
      answered: () => Bun.sleep(0),
    }
    return said(
      eraseVolume("one", HANDOFF_MS, (name, patience, tellStage) =>
        openThere(name, patience, tellStage, lock, this),
      ),
    )
  }
}
const DONE = "done"
const CORRUPT = "CORRUPT_DISK"
const said = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => DONE,
    (error: unknown) => {
      const trouble = troubleOf(error)
      return "code" in trouble ? trouble.code : (nameOf(trouble.errno) ?? String(trouble.errno))
    },
  )
const nameOf = (errno: number): string | undefined =>
  Object.entries(Errno).find(([, number]) => number === errno)?.[0]
/** All that a start does with a volume. */
async function start(file: MemoryFile): Promise<void> {
  const memory = newMemory(AT)
  const storage = new Site(file)
  const opened = await VolumeFile.open("one", await VolumeFile.root(storage), storage)
  const disk = await mountVolume(memory, AT, new ToldFile(opened, () => {}))
  const files = new Files(memory, AT, 1)
  files.loader = disk.loader
  installNow(files, IMAGE)
}

/** Places in the volume without which nothing starts: some for the mount, others for whoever looks for names. */
const VITAL: number[] = []
for (const at of inUse) if ((await said(start(damagedAt(at)))) === CORRUPT) VITAL.push(at)

test("wherever a volume is damaged, a start that fails says so, and only such a volume is erased", async () => {
  expect(VITAL.length).toBeGreaterThan(4)
  const outcomes = new Set<string>()
  for (const at of inUse) {
    const started = await said(start(damagedAt(at)))
    const site = new Site(damagedAt(at))
    const erased = await site.erase()
    outcomes.add(`${started}, ${erased}, ${site.files.size} left`)
  }
  expect(Array.from(outcomes).toSorted()).toEqual([
    "CORRUPT_DISK, done, 0 left",
    "done, EINVAL, 1 left",
  ])
})

/** The same bytes on a device that fails at one read, or at all from there on. */
class FailingFile extends MemoryFile {
  reads = 0
  constructor(
    start: MemoryFile,
    private readonly fails: (read: number) => boolean,
  ) {
    super(start)
  }
  override read(into: Uint8Array, options: { at: number }): number {
    if (this.fails(this.reads++)) throw new Error("the device fails")
    return super.read(into, options)
  }
}
const MOST_READS = 2000
test("a volume that cannot be read is never erased, whichever read fails", async () => {
  const found = new Set<string>()
  for (const from of [USED].concat(VITAL.map(damagedAt))) {
    const whole = new FailingFile(from, () => false)
    await new Site(whole).erase()
    expect(whole.reads).toBeLessThan(MOST_READS)
    for (let n = 0; n < whole.reads; n++)
      for (const fails of [(read: number) => read === n, (read: number) => read >= n]) {
        const file = new FailingFile(from, fails)
        const site = new Site(file)
        found.add(await site.erase())
        expect(site.files.size).toBe(1)
      }
  }
  expect(Array.from(found).toSorted()).toEqual(["EINVAL", "EIO"])
})

test("a volume that stays has the same bytes and the same length, also one that is empty or cut off", async () => {
  const cut = new MemoryFile(USED)
  cut.truncate(USED.getSize() - PAGE)
  for (const from of [USED, new MemoryFile(), cut]) {
    const file = new MemoryFile(from)
    const { flushes } = file
    expect(await new Site(file).erase()).toBe("EINVAL")
    expect(file.getSize()).toBe(from.getSize())
    expect(Buffer.compare(file.data, from.data)).toBe(0)
    expect(file.flushes).toBe(flushes)
  }
})

test("a volume that isn't there is not made", async () => {
  const site = new Site()
  expect(await site.erase()).toBe(DONE)
  expect(site.files.size).toBe(0)
  expect(site.calls).not.toContain("create")
})

test("when the site is cleared before the volume is deleted, what the next tab has stays", async () => {
  const site = new Site(damagedAt(VITAL[0]!))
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
  expect(await site.erase()).toBe("OWNER_LOST")
  expect(Array.from(site.files.keys())).toEqual(["one.5678"])
  expect(site.calls).not.toContain("remove")
  expect(troubleOf(new SiteCleared())).toMatchObject({ code: "OWNER_LOST" })
})

test("a volume that somebody has is busy, and is not opened", async () => {
  const lock = {
    take: (signal: AbortSignal) =>
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      ),
    isTaken: () => Promise.resolve(true),
    answered: () => Bun.sleep(0),
  }
  const site = new Site(damagedAt(VITAL[0]!))
  const erasing = eraseVolume("one", HANDOFF_MS, (name, patience, tellStage) =>
    openThere(name, patience, tellStage, lock, site),
  )
  const error = await erasing.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(DiskRefusal)
  expect((error as DiskRefusal).trouble).toMatchObject({ errno: Errno.EBUSY })
  expect(site.opened).toBe(0)
  expect(site.files.size).toBe(1)
})
