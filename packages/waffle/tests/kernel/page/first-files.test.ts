/** The files that a system begins with: a start makes the same ones whatever the core is written in, also after another start, or half of one. */
import { handlesOf } from "../audit/handles.ts"
import { afterAll, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Open } from "../../../kernel/abi/wire.ts"
import { Making } from "../../../kernel/core/making.ts"
import { installImage, SystemImage } from "../../../kernel/late/system-image.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { LAST, numberedLog } from "../../store/numbered-log.ts"
import { Access, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import { Durable, Head, LAST_FILE } from "../../../kernel/tables/store.ts"
import type { PageLoader } from "../../../store/disk/disk-loads.ts"
import { formatFiles, PageInRust } from "../core.ts"
import { PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { SOURCE_WORDS, Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { check } from "../audit/store.ts"
import { treeOf, unlike } from "../core/whole-tree.ts"
import { NearDisk } from "../late/near-disk.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { memoryFor, pageCore } from "./api/memory.ts"
import { NO_END } from "./api/start-later.ts"
import { Beside, patiently } from "./beside.ts"

await chooseForFile(afterAll)

const AT = kernelLayout({ pages: 512, processes: 32 })
const KEEPER = PAGE_OWNER + 3
/** So many that their names take several parts of the list. */
const NAMES = 60
/** More saves than an installation makes. */
const INSTALLED = 400
const text = new TextEncoder()

/** A system with these programs, each at a path in `/usr/bin` and one in `/bin`. `version` says which bytes they have. */
const imageOf = (names: readonly string[], version: number): SystemImage =>
  new SystemImage({
    entries: names.map((name, i) => ({
      name,
      source: new Int32Array(SOURCE_WORDS).fill(version * 1000 + i),
      paths: [`/usr/bin/${name}`, `/bin/${name}`],
      at: 0,
      size: version * 1000 + i,
    })),
    bytes: new SharedArrayBuffer(1),
  })
const MANY = Array.from({ length: NAMES }, (_, i) => `a-program-with-a-long-name-${i}`)
const FIRST = imageOf(MANY.concat("sh", "cat"), 1)
/** An update has other bytes, one program more, and most of the old ones no longer. */
const NEXT = imageOf(MANY.slice(40).concat("sh", "ls"), 2)

const ends: (() => void)[] = []
afterAll(() => {
  for (const end of ends.splice(0)) end()
})
/** The page of a new system whose files are in this volume, or only in memory. */
function pageOn(volume?: MemoryFile) {
  const { memory, core } = memoryFor(AT)
  let near: NearDisk | undefined
  if (volume) {
    near = new NearDisk(memory, AT, true, volume)
    ends.push(() => near!.end())
  } else formatFiles(memory, AT, Durable.NO)
  const kernel = new PageOwner(memory, AT, undefined, (owner) => pageCore(owner, core))
  const files = new PageFiles(kernel.page.files, NO_END)
  /** Saves all and ends the disk Worker, as a page that is closed. */
  const close = (): void => {
    near!.forget()
    near!.end()
  }
  /** Lines about files alone. What waits for the disk or stays in memory is different with each. */
  const tree = (): readonly string[] => {
    const lines = linesOf(files, near?.disk.loader)
    // A directory listing can contain names missing from the lookup buckets.
    expect(check(files)).toEqual([])
    return lines
  }
  const beside = new Beside(memory, AT)
  return { memory, kernel, files, tree, close, core, beside, disk: near?.disk }
}
/** `work` comes before each step of the page, also before one that is done again. */
function atEachStep(files: PageFiles, work: () => void): void {
  const patient = files.patient.bind(files)
  files.patient = (step) =>
    patient(() => {
      work()
      return step()
    })
}
const linesOf = (files: PageFiles, disk?: PageLoader): readonly string[] =>
  treeOf({ files }, new Map(), disk)
    .filter((line) => line.startsWith("/"))
    .map((line) => line.replace(/, (saved|to save)/, ""))
/** The complete trees from the original installer, after the first start and after its update. */
const firstFiles = readFileSync(new URL("../core/answers/first-image.txt", import.meta.url), "utf8")
  .trimEnd()
  .split("\n")
const nextFiles = readFileSync(new URL("../core/answers/next-image.txt", import.meta.url), "utf8")
  .trimEnd()
  .split("\n")
const namesIn = (lines: readonly string[]): readonly string[] =>
  lines.map((line) => line.slice(0, line.indexOf(":"))).toSorted()
const expectSame = (got: readonly string[], want: readonly string[]): void =>
  expect(unlike(want, got)).toEqual([])

test("files in memory begin with the directories, the devices and all programs", async () => {
  const { files, tree } = pageOn()
  await installImage(files, FIRST)
  expectSame(tree(), firstFiles)
  expect(handlesOf(files)).toEqual([])
})

test("a volume has the same after each start, and an update takes the programs away that it no longer has", async () => {
  const volume = new MemoryFile()
  for (const image of [FIRST, FIRST, NEXT]) {
    const { files, tree, close } = pageOn(volume)
    await installImage(files, image)
    expect(handlesOf(files)).toEqual([])
    expectSame(tree(), image === FIRST ? firstFiles : nextFiles)
    close()
  }
})

test("an update leaves what somebody has put in the place of a program, and names of others", async () => {
  const volume = new MemoryFile()
  const first = pageOn(volume)
  await installImage(first.files, FIRST)
  first.close()

  const second = pageOn(volume)
  await installImage(second.files, FIRST)
  const bytes = text.encode("#!/bin/sh\n")
  second.beside.make([
    { kind: Making.TEXT, path: "/usr/bin/mine", mode: 0o755, bytes },
    { kind: Making.LINK, path: "/usr/bin/link", target: "cat" },
  ])
  const { system } = second.beside
  // One of the image with other bytes is a program of its own from then on.
  for (const name of ["cat", "sh"]) {
    expect(system.unlink(`/usr/bin/${name}`)).toBe(0)
    expect(system.write(`/usr/bin/${name}`, bytes)).toBe(bytes.length)
  }
  second.close()

  const third = pageOn(volume)
  await installImage(third.files, NEXT)
  const names = namesIn(third.tree()).filter(
    (path) => path.startsWith("/usr/bin/") || path.startsWith("/bin/"),
  )
  const own = ["/usr/bin/mine", "/usr/bin/link", "/usr/bin/cat"]
  const wanted = NEXT.entries.flatMap(({ paths }) => paths).concat(own)
  expect(names).toEqual(wanted.toSorted())
  const { system: reader } = third.beside
  for (const name of ["cat", "sh", "mine"])
    expect(reader.stat(`/usr/bin/${name}`)).toMatchObject({ size: bytes.length })
  third.close()
})

test("a start goes on when others have the lock at each of its steps, and leaves nothing open", async () => {
  const volume = new MemoryFile()
  const first = pageOn(volume)
  await installImage(first.files, FIRST)
  first.close()
  const { files, tree, close } = pageOn(volume)
  const others = new LockKeeper(files, KEEPER)
  // Only for as long as `work` takes, because the disk is in this thread too, and waits for the lock without an end.
  const whileKept = <T>(work: () => T): T => {
    others.take()
    try {
      return work()
    } finally {
      others.drop()
    }
  }
  const [patient, readdir] = [files.patient.bind(files), files.readdir.bind(files)]
  let refused = 0
  files.patient = (work) => {
    let tries = 0
    return patient(() => {
      if (tries++ > 0) return work()
      refused++
      return whileKept(work)
    })
  }
  files.readdir = (...given) => {
    files.readdir = readdir
    return whileKept(() => readdir(...given))
  }
  await installImage(files, NEXT)
  expect(refused).toBeGreaterThan(1)
  expect(handlesOf(files)).toEqual([])
  expectSame(tree(), nextFiles)
  close()
})

test("a full disk is no reason to refuse any of it", async () => {
  const volume = new MemoryFile()
  for (const image of [FIRST, NEXT]) {
    const { files, tree, close } = pageOn(volume)
    const { w } = files
    atEachStep(files, () => {
      w[Head.FULL] = StoreErrno.NOSPC
      // Nothing has changed since, so whoever needs room is refused without another look.
      w[Head.FULL_AT] = w[Head.CHANGES]!
    })
    await installImage(files, image)
    expectSame(tree(), image === FIRST ? firstFiles : nextFiles)
    w[Head.FULL] = 0
    close()
  }
})

test("without a file number left a volume still starts, and a program can remove its old temporary files", async () => {
  const volume = new MemoryFile()
  const old = "/tmp/old"
  const bytes = text.encode("from the last session")
  const first = pageOn(volume)
  await installImage(first.files, FIRST)
  first.files.w[Head.NEXT_FILE] = LAST_FILE
  const before = first.beside.user
  expect(await patiently(() => before.write(old, bytes))).toBe(bytes.length)
  expect(await patiently(() => before.write("/tmp/new", bytes))).toBe(-StoreErrno.NOSPC)
  first.close()

  const second = pageOn(volume)
  await installImage(second.files, FIRST)
  const { user } = second.beside
  const seen = await patiently(() => user.stat(old))
  expect(seen).toMatchObject({ size: bytes.length, ino: LAST_FILE })
  expect(await patiently(() => user.unlink(old))).toBe(0)
  second.close()

  const third = pageOn(volume)
  await installImage(third.files, FIRST)
  expectSame(third.tree(), firstFiles)
  const after = third.beside.user
  expect(await patiently(() => after.write("/tmp/new", bytes))).toBe(-StoreErrno.NOSPC)
  third.close()
})

test("when nothing more can be saved a volume still starts, also with an update, and has all that was saved", async () => {
  const volume = numberedLog(LAST - INSTALLED)
  const [saved, old] = ["/home/user/saved", "/tmp/old"]
  const bytes = text.encode("from the last save")
  const first = pageOn(volume)
  await installImage(first.files, FIRST)
  const before = first.beside.user
  expect(await patiently(() => before.write(saved, bytes))).toBe(bytes.length)
  while (first.disk!.log.group < LAST) {
    expect(await patiently(() => before.write(old, bytes))).toBe(bytes.length)
    expect(first.disk!.commit()).toBe(0)
  }
  first.close()

  for (const image of [FIRST, FIRST, NEXT, NEXT]) {
    const { files, tree, close, disk, beside } = pageOn(volume)
    await installImage(files, image)
    const wanted = (image === FIRST ? firstFiles : nextFiles).concat(`${saved}:`)
    expect(namesIn(tree())).toEqual(namesIn(wanted))
    const { user } = beside
    const found = await patiently(() => user.open(saved))
    const into = new Uint8Array(bytes.length)
    expect(await patiently(() => user.readFrom(found, into))).toBe(bytes.length)
    expect(into).toEqual(bytes)
    expect(user.close(found)).toBe(0)
    expect(await patiently(() => user.unlink(saved))).toBe(0)
    expect(disk!.commit()).toBe(-StoreErrno.NOSPC)
    close()
  }
})

test("a start that is given up while others keep the lock makes nothing more", async () => {
  const { files, tree } = pageOn()
  const before = tree()
  const others = new LockKeeper(files, KEEPER)
  others.take()
  const over = new AbortController()
  const installing = installImage(files, FIRST, over.signal)
  over.abort(new Error("nobody wants it"))
  others.drop()
  await expect(installing).rejects.toThrow("nobody wants it")
  expectSame(tree(), before)
})

test("the next start makes what one that ended half way has left out", async () => {
  const volume = new MemoryFile()
  for (const steps of [1, 2, 3, 4]) {
    const { files, close } = pageOn(volume)
    const over = new AbortController()
    let left = steps
    atEachStep(files, () => {
      if (left-- === 0) over.abort(new Error("over"))
    })
    await installImage(files, steps % 2 === 0 ? NEXT : FIRST, over.signal).catch(() => {})
    close()
  }
  const { files, tree, close } = pageOn(volume)
  await installImage(files, NEXT)
  expectSame(tree(), nextFiles)
  close()
})

test("a start says where a file is in the way of its programs", async () => {
  const { files, beside } = pageOn()
  expect(beside.system.write("/usr", text.encode("a file"))).toBe(6)
  await expect(installImage(files, FIRST)).rejects.toThrow(
    new RegExp(`^/usr/bin.*: ${-StoreErrno.NOTDIR}$`),
  )
})

test("a start makes the directory that a link names, and puts the programs there", async () => {
  const volume = new MemoryFile()
  const first = pageOn(volume)
  await installImage(first.files, FIRST)
  expect(first.beside.system.symlink("/moved/tools", "/opt")).toBe(0)
  first.close()
  const { files, beside, close } = pageOn(volume)
  const [entry] = FIRST.entries
  const image = new SystemImage({
    entries: [{ ...entry!, paths: ["/opt/tool"] }],
    bytes: new SharedArrayBuffer(1),
  })
  await installImage(files, image)
  expect(beside.system.stat("/moved/tools/tool")).toMatchObject({ size: entry!.size })
  close()
})

test("what somebody writes to a former program after the look at it stays", async () => {
  const { files, beside, close } = pageOn(new MemoryFile())
  await installImage(files, FIRST)
  const { system } = beside
  const inRust = files.inRust!
  const look = inRust.look.bind(inRust)
  const bytes = text.encode("no program of the system")
  // Nothing of the program itself, which nobody can bring here.
  const replace = (path: string): void => {
    const fd = system.open(path, { how: Open.TRUNC, access: Access.Write })
    expect(system.writeTo(fd, bytes)).toBe(bytes.length)
    expect(system.close(fd)).toBe(0)
  }
  let looks = 0
  inRust.look = (path) => {
    const facts = look(path)
    if (path === "/usr/bin/cat" && typeof facts === "object" && looks++ === 0) replace(path)
    return facts
  }
  await installImage(files, NEXT)
  expect(looks).toBe(2)
  expect(system.stat("/usr/bin/cat")).toMatchObject({ size: bytes.length })
  close()
})

test.each([
  [new RangeError("no memory"), Errno.ENOMEM],
  [new Error("the kernel's module was built for other tables"), Errno.EIO],
])("a start without its core fails: %s", async (cause, errno) => {
  const { memory, core } = memoryFor(AT)
  formatFiles(memory, AT, Durable.NO)
  const heard: unknown[] = []
  const hear = (error: unknown): void => void heard.push(error)
  const fails = (): never => {
    throw cause
  }
  const { page } = new PageOwner(
    memory,
    AT,
    undefined,
    (owner) => new PageInRust(owner, core, hear, fails),
  )
  const files = new PageFiles(page.files, NO_END)
  const error: unknown = await installImage(files, FIRST).catch((thrown: unknown) => thrown)
  expect(isVfsErrnoError(error) && error.errno).toBe(errno)
  expect(error).toMatchObject({ cause })
  expect(heard).toEqual([cause])
})
