/** The browser ends a volume's file while a start reads it, as WebKit does when a page comes back from the background. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { mountVolume } from "../../../../kernel/page/disk-mount.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { VolumeFile } from "../../../../store/disk/disk-file.ts"
import { EndingFile } from "../../../store/ending-file.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import { Errno as StoreErrno } from "../../../../kernel/tables/files.ts"
import { diskSide } from "../../disk-side.ts"
import { chooseForFile } from "../../scene.ts"
import { memoryFor } from "../api/memory.ts"
import { contentsOf, imageOf, put, read, Site, startOn, usedVolume } from "./used-volume.ts"

await chooseForFile(afterAll)

test("a storage restart just after the file opens still lets the start read the saved volume", async () => {
  const image = imageOf(["/usr/bin/sh"])
  const path = "/work/kept"
  const site = new Site(await usedVolume(image, (programs) => put(programs, path)))
  const handle = site.handle.bind(site)
  spyOn(site, "handle").mockImplementationOnce((name) => {
    const opened = handle(name)
    site.run++
    return opened
  })
  const file = await VolumeFile.open("one", await VolumeFile.root(site), site)
  expect(read(await startOn(file, image), path)).toEqual(contentsOf(path))
  expect(site.calls).toEqual(["keys", "create", "look"])
})

const MINE = Array.from({ length: 5 }, (_, i) => `/home/user/mine${i}`)
/** So many that each list of names that begins with the same number is looked through. */
const NOBODY = Array.from({ length: 400 }, (_, i) => `/usr/bin/nobody${i}`)

test("a start whose file ends at any call finds every name, and hears of all others that they are not there", async () => {
  const image = imageOf(["/usr/bin/sh", "/bin/sh"])
  const whole = await usedVolume(image, (programs) => {
    for (const path of MINE) put(programs, path)
  })
  const undisturbed = new EndingFile(new MemoryFile(whole))
  await startOn(undisturbed, image)
  const { calls } = undisturbed
  expect(calls).toBeGreaterThan(10)
  for (let end = 1; end <= calls; end++) {
    const file = new EndingFile(new MemoryFile(whole), (call) => call === end)
    const programs = await startOn(file, image)
    expect([end, file.reopened]).toEqual([end, 1])
    for (const path of MINE) expect([end, read(programs, path)]).toEqual([end, contentsOf(path)])
    const found = NOBODY.filter((path) => read(programs, path) !== -StoreErrno.NOENT)
    expect([end, found]).toEqual([end, []])
  }
})

test("a start makes a new volume although the file ends at any call, also while it gets longer", async () => {
  const image = imageOf(["/usr/bin/sh"])
  let grown = 0
  class Growing extends EndingFile {
    override truncate(size: number): void {
      grown++
      super.truncate(size)
    }
  }
  const undisturbed = new Growing(new MemoryFile())
  await startOn(undisturbed, image)
  expect(grown).toBeGreaterThan(0)
  for (let end = 1; end <= undisturbed.calls; end++) {
    const file = new EndingFile(new MemoryFile(), (call) => call === end)
    const programs = await startOn(file, image)
    expect([end, file.reopened]).toEqual([end, 1])
    put(programs, "/home/user/mine")
    expect([end, read(programs, "/home/user/mine")]).toEqual([end, contentsOf("/home/user/mine")])
  }
})

/** Each link fills a node of the tree, and there are more than the disk Worker keeps in memory. */
const FOLDERS = Array.from({ length: 20 }, (_, i) => `/many${i}`)
const LINKS = 60
const TARGET = "t".repeat(4000)
/** The reads of a start end with those of names that have left memory again. */
const LAST_CALLS = 25

test("a start goes on when the file ends while it reads names once more", async () => {
  const at = kernelLayout({ pages: 512, processes: 32 })
  const needed = FOLDERS.map((folder) => `${folder}/sh`)
  const whole = await usedVolume(imageOf(["/usr/bin/sh"]), (programs) => {
    for (const folder of FOLDERS) {
      expect(programs.mkdir(folder, 0o755)).toBe(0)
      for (let i = 0; i < LINKS; i++) expect(programs.symlink(TARGET, `${folder}/link${i}`)).toBe(0)
      // Only what is saved can make room for the next ones.
      expect(programs.sync()).toBe(0)
    }
  })
  const mount = async (file: EndingFile): Promise<ToldFile> => {
    const { memory } = memoryFor(at)
    const told = new ToldFile(file, () => {})
    await mountVolume(memory, at, told, needed, undefined, diskSide(memory, at).make)
    return told
  }
  const undisturbed = new EndingFile(new MemoryFile(whole))
  await mount(undisturbed)
  let late = 0
  for (let end = undisturbed.calls - LAST_CALLS; end <= undisturbed.calls; end++) {
    const told = await mount(new EndingFile(new MemoryFile(whole), (call) => call === end))
    // One that ends before the volume is open is opened again by the start itself.
    if (told.isLost) late++
  }
  expect(late).toBeGreaterThan(0)
})
