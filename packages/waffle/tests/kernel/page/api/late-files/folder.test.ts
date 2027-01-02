/** `createPending` and `fillPending` of a folder, with files in memory, on a disk, and on one that forgets what it can. */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import type { PathStat, RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { FileRows } from "../../../core/file-rows.ts"
import { newStat } from "../../../../../kernel/tables/files.ts"
import { USER } from "../../../../../kernel/tables/layout.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { afterCrash, bytesOf, endAll, read, start, waiting } from "../rooted/product.ts"
import { fill, optionsFor, stageOf } from "./reader.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const TEXT = "pending bytes ".repeat(600)
const visible = { durability: "visible" } as const
const durable = { durability: "durable" } as const
const NOT_PENDING = Errno.ESTALE

/** Where files can be: the first volume on each disk, and another one, which is in memory. */
const PLACES = [
  { what: "in memory", disk: Disk.NONE },
  { what: "on a disk", disk: Disk.CALM },
  { what: "on a disk that forgets", disk: Disk.FORGETFUL },
  { what: "in another volume", disk: Disk.CALM, isMounted: true },
]
for (const { what, disk, isMounted } of PLACES)
  describe(what, () => {
    const setup = async (): Promise<FileRuntime & { root: RootedFilesystem }> => {
      const all = await start({ disk })
      all.beside.root.mkdir("/pkg")
      if (isMounted) all.beside.root.mount("/pkg")
      return { ...all, root: await all.filesystem.root("/pkg") }
    }

    test("a file stays the same one when it gets its contents", async () => {
      const { root, filesystem } = await setup()
      await root.createPending("tool", await optionsFor(TEXT, 0o751))
      await root.link("tool", "alias")
      const file = await root.stat("tool")
      expect(file).toMatchObject({
        kind: "file",
        pending: true,
        size: BigInt(TEXT.length),
        mode: 0o751,
        nlink: 2n,
        uid: 0,
        gid: 0,
      })
      await root.mkdir("dir")
      await root.rename("tool", "dir/moved")
      await root.chmod("dir/moved", 0o747)
      await root.setTimes("alias", { mtimeNs: 123_456_000_000n })
      const { pending, ...before } = await root.stat("alias")
      expect(pending).toBe(true)
      await fill(root, file, TEXT)
      expect(await root.stat("alias")).toEqual(before)
      expect(await read(root, "dir/moved")).toBe(TEXT)
      expect(await filesystem.readText("/pkg/dir/moved")).toBe(TEXT)
      expect(await errnoOf(fill(root, file, TEXT))).toBe(NOT_PENDING)
    })

    test("wrong contents are refused, and a stage can be used after a refusal", async () => {
      const all = await setup()
      const { root } = all
      await root.createPending("tool", await optionsFor(TEXT))
      const file = await root.stat("tool")
      for (const wrong of [TEXT.slice(1), TEXT.toUpperCase(), ""])
        expect(await errnoOf(fill(root, file, wrong))).toBe(Errno.EIO)
      expect(await root.stat("tool")).toEqual(file)
      // Whoever created this one was wrong about its size.
      await root.createPending("longer", { ...(await optionsFor(TEXT)), size: 1n })
      expect(await errnoOf(fill(root, await root.stat("longer"), TEXT))).toBe(Errno.EIO)

      const stage = await stageOf(root, TEXT)
      const other = { ino: file.ino, version: { ...file.version, content: "other" } }
      expect(await errnoOf(root.fillPending(other, stage, visible))).toBe(NOT_PENDING)
      const unknown = { ino: file.ino + 1000n, version: file.version }
      expect(await errnoOf(root.fillPending(unknown, stage, visible))).toBe(NOT_PENDING)
      await root.fillPending(file, stage, visible)
      expect(await read(root, "tool")).toBe(TEXT)
      // It was used up.
      expect(await errnoOf(root.fillPending(file, stage, visible))).not.toEqual({
        answer: undefined,
      })
      expect(waiting(all)).toEqual([])
    })

    test("only a file with a name below the folder is filled", async () => {
      const { root, filesystem } = await setup()
      await root.mkdir("dir")
      await root.mkdir("dir/deep")
      const below = await filesystem.root("/pkg/dir")
      await below.createPending("deep/small", await optionsFor("tiny"))
      const file = await below.stat("deep/small")
      const stage = await stageOf(below, "tiny")
      await root.rename("dir/deep/small", "moved")
      expect(await errnoOf(below.fillPending(file, stage, visible))).toBe(NOT_PENDING)
      await root.link("moved", "dir/deep/another")
      await below.fillPending(file, stage, visible)
      expect(await read(root, "moved")).toBe("tiny")
      expect((await root.stat("moved")).blocks).toBe(file.blocks)
    })

    test("a file that was emptied, removed or replaced is no longer pending", async () => {
      const { root } = await setup()
      const ways: Readonly<Record<string, () => Promise<unknown>>> = {
        emptied: async () =>
          (await root.open("emptied", { access: "write", truncate: true })).close(),
        removed: () => root.unlink("removed"),
        replaced: () =>
          root.replaceFile("replaced", bytesOf("new"), { ...visible, operation: "replace" }),
      }
      for (const [name, work] of Object.entries(ways)) {
        await root.createPending(name, await optionsFor(TEXT))
        const file = await root.stat(name)
        await work()
        expect(await errnoOf(fill(root, file, TEXT))).toBe(NOT_PENDING)
      }
      expect(await read(root, "emptied")).toBe("")
      expect(await read(root, "replaced")).toBe("new")
    })

    test("only the page's reads of contents are refused", async () => {
      const { root, filesystem } = await setup()
      const isPending = { code: "CONTENT_PENDING" }
      await root.createPending("tool", await optionsFor(TEXT))
      await root.symlink("tool", "link")
      for (const read of [
        () => root.readFile("tool"),
        () => root.openRevision("tool"),
        () => root.open("tool", { access: "readwrite" }),
        () => filesystem.readFile("/pkg/link"),
      ])
        await expect(read()).rejects.toMatchObject(isPending)
      expect(await filesystem.stat("/pkg/link")).toMatchObject({ pending: true, kind: "file" })
      const list: unknown[] = []
      for await (const page of root.readdir(".")) list.push(...page.map(({ kind }) => kind))
      expect(list.toSorted()).toEqual(["file", "symlink"])
    })

    test("a file without contents has nothing to wait for", async () => {
      const { root } = await setup()
      await root.createPending("empty", await optionsFor(""))
      const { pending, ...file } = await root.stat("empty")
      if (pending) await fill(root, file, "")
      expect((await root.stat("empty")).pending).toBeUndefined()
      expect(await read(root, "empty")).toBe("")
    })

    test("a page creates only what it may, and nothing where something is", async () => {
      const { root } = await setup()
      const options = await optionsFor(TEXT)
      await root.createPending("tool", options)
      await root.symlink("nowhere", "link")
      await root.mkdir("dir")
      for (const path of ["tool", "link", "dir"])
        expect(await errnoOf(root.createPending(path, options))).toBe(Errno.EEXIST)
      expect(await errnoOf(root.createPending("none/tool", options))).toBe(Errno.ENOENT)
      expect(await errnoOf(root.createPending("tool/below", options))).toBe(Errno.ENOTDIR)
      const wrong = [
        { ...options, sha256: options.sha256.toUpperCase() },
        { ...options, sha256: "12" },
        { ...options, size: -1n },
        { ...options, size: 2n ** 60n },
        { ...options, size: 5 as never },
        { ...options, mode: 0o200000 },
      ]
      for (const each of wrong)
        expect(await errnoOf(root.createPending("new", each))).toBe(Errno.EINVAL)
      expect(await errnoOf(root.stat("new"))).toBe(Errno.ENOENT)
      const own = await stageOf(root, TEXT)
      const file = await root.stat("tool")
      const durability = "soon" as never
      expect(await errnoOf(root.fillPending(file, own, { durability }))).toBe(Errno.EINVAL)
      expect(await errnoOf(root.fillPending({ ...file, ino: 5 as never }, own, visible))).toBe(
        Errno.EINVAL,
      )
      expect(await errnoOf(root.fillPending(file, {} as never, visible))).toBe(Errno.EINVAL)
      await own.abort()
    })
  })

test("a file with the contents of a program of the system needs nobody, and can be filled all the same", async () => {
  const { filesystem } = await start({ tool: bytesOf(TEXT) })
  const root = await filesystem.root("/work")
  for (const name of ["read", "filled"]) await root.createPending(name, await optionsFor(TEXT))
  expect((await root.stat("read")).pending).toBeUndefined()
  expect(await read(root, "read")).toBe(TEXT)
  await fill(root, await root.stat("filled"), TEXT)
  expect(await read(root, "filled")).toBe(TEXT)
})

test("a free row that still has the number of a pending file is passed over", async () => {
  const { files, filesystem, beside } = await start()
  const root = await filesystem.root("/work")
  await root.createPending("first", await optionsFor(TEXT))
  await root.createPending("tool", await optionsFor(TEXT))
  const [free, row] = ["/work/first", "/work/tool"].map((path) => beside.world.rowOf(path)) as [
    number,
    number,
  ]
  expect(free).toBeLessThan(row)
  await root.unlink("first")
  const old = newStat()
  new FileRows(files).fill(free, old)
  expect(old.aux).toBe(0)
  // As after a change that was undone, whose number the next file gets in another row.
  const identityOf = files.identityOf.bind(files)
  const numbers = spyOn(files, "identityOf")
  numbers.mockImplementation((each) => identityOf(each === free ? row : each))
  await fill(root, await root.stat("tool"), TEXT)
  expect(numbers.mock.calls.flat()).toContain(free)
  expect(await read(root, "tool")).toBe(TEXT)
})

test("behind a program's link the page creates what the program could, in its name", async () => {
  const { filesystem, beside } = await start()
  await filesystem.mkdirp("/work/open")
  beside.root.mkdir("/work/closed", 0o755, { uid: 0, gid: 0 })
  for (const name of ["open", "closed"])
    expect(beside.user.symlink(name, `/work/to-${name}`)).toBe(0)
  const root = await filesystem.root("/work")
  const options = await optionsFor(TEXT)
  await root.createPending("to-open/tool", options)
  expect(await root.stat("open/tool")).toMatchObject({ uid: USER, gid: USER, pending: true })
  expect(await errnoOf(root.createPending("to-closed/tool", options))).toBe(Errno.EACCES)
  // The directory belongs to the programs' user, but the page is root here.
  await root.createPending("open/own", options)
  expect(await root.stat("open/own")).toMatchObject({ uid: 0, gid: 0, pending: true })
})

test("a program can fill a pending file after restart beside a private directory", async () => {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file })
  const options = { asUser: true, symlinks: "reject" } as const
  const home = await filesystem.root("/work", options)
  const system = await filesystem.root("/work")
  await home.mkdir("bin")
  await home.createPending("bin/tool", await optionsFor(TEXT))
  const pending = await home.stat("bin/tool")
  await system.mkdir("private", { mode: 0o700 })
  await home.sync()

  const next = await afterCrash(file)
  const reopened = await next.filesystem.root("/work", options)
  // Nothing has looked up the file by name in the new runtime.
  await fill(reopened, pending, TEXT, "durable")
  expect(await read(reopened, "bin/tool")).toBe(TEXT)
  expect(await errnoOf(reopened.stat("private/tool"))).toBe(Errno.EACCES)
})

test("the next page after a crash finds the same file, first pending and then filled", async () => {
  const file = new MemoryFile()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/work")
  await root.mkdir("dir")
  await root.createPending("dir/tool", await optionsFor(TEXT))
  await root.sync()
  const original = await root.stat("dir/tool")

  const next = await afterCrash(file)
  const again = await next.filesystem.root("/work")
  expect(same(await again.stat("dir/tool"))).toEqual(same(original))
  const after = await afterCrash(file)
  const last = await after.filesystem.root("/work")
  // The number is all that it knows of it.
  await last.fillPending(original, await stageOf(last, TEXT), durable)
  expect(await read(last, "dir/tool")).toBe(TEXT)
  expect((await last.stat("dir/tool")).version).toEqual(original.version)
})
const same = ({ dev: _, ...stat }: PathStat): unknown => stat

test("a durable fill needs a volume that is kept, and it is kept when the call is over", async () => {
  const file = new MemoryFile()
  const { filesystem, beside } = await start({ disk: Disk.CALM, file })
  beside.root.mkdir("/mnt")
  beside.root.mount("/mnt")
  expect(beside.root.chmod("/mnt", 0o777)).toBe(0)
  const passing = await filesystem.root("/mnt")
  await passing.createPending("tool", await optionsFor(TEXT))
  const stage = await stageOf(passing, TEXT)
  const pending = await passing.stat("tool")
  expect(await errnoOf(passing.fillPending(pending, stage, durable))).toBe(Errno.ENOTSUP)
  await passing.fillPending(pending, stage, visible)

  const root = await filesystem.root("/work")
  await root.createPending("tool", await optionsFor(TEXT))
  await fill(root, await root.stat("tool"), TEXT, "durable")
  const next = await afterCrash(file)
  expect(await next.filesystem.readText("/work/tool")).toBe(TEXT)
})

test("on a full disk a durable fill changes nothing, and its stage can be used later", async () => {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file })
  const root = await filesystem.root("/work")
  await root.createPending("tool", await optionsFor(TEXT))
  await root.sync()
  const pending = await root.stat("tool")
  file.isDiskFull = true
  const stage = await stageOf(root, TEXT)
  const ask = () => root.fillPending(pending, stage, durable)
  expect(await errnoOf(ask())).toBe(Errno.ENOSPC)
  expect(await root.stat("tool")).toEqual(pending)
  file.isDiskFull = false
  await ask()
  const next = await afterCrash(file)
  expect(await next.filesystem.readText("/work/tool")).toBe(TEXT)
})
