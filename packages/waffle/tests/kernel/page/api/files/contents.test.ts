/** Reading and writing whole files, as a product does it. */
import { afterEach, describe, expect, test } from "bun:test"
import { Errno, type ErrnoCode, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { FileSizeLimitError } from "../../../../../kernel/page/types/files.ts"
import { type Files, newStat, OpenFlag, ROOT_INO, USER } from "../../../core.ts"
import { Disk, errnoOf, fileRuntime, type FileRuntime, type Wanted } from "./file-runtime.ts"

const MIB = 1024 * 1024
const encoder = new TextEncoder()
const bytesOf = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text)
/** No two places that a mistake could mix up have the same byte. */
const pattern = (length: number, seed = 0): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length }, (_, at) => (at * 31 + (at >> 8) + seed) & 0xff)

let made: FileRuntime | undefined
async function start(wanted: Wanted = {}): Promise<FileRuntime> {
  made = await fileRuntime(wanted)
  await made.runtime.filesystem.ready()
  return made
}
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})

test("a product writes, reads, lists and removes its files", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/app/src/main.ts", "export {}\n")
  await filesystem.writeFile("/work/app/data", pattern(3))
  expect(await filesystem.readText("/work/app/src/main.ts")).toBe("export {}\n")
  expect(await filesystem.readFile("work/app/data")).toEqual(pattern(3))
  expect(await filesystem.listFiles("/work")).toEqual(["/work/app/data", "/work/app/src/main.ts"])
  await filesystem.move("/work/app/data", "/work/old/data")
  expect(await filesystem.remove("/work/app")).toBe(true)
  expect(await filesystem.listFiles("/work")).toEqual(["/work/old/data"])
  expect(await filesystem.readFile("/work/app/data")).toBeUndefined()
})

describe.each([Disk.NONE, Disk.FORGETFUL])("with the disk %s", (disk) => {
  test("contents of every size come back whole, also in a file that had others", async () => {
    const { filesystem } = await start({ disk })
    const sizes = [0, 1, 4096, 256 * 1024, 256 * 1024 + 1, MIB + 5, 300_000, 7, 0]
    for (const [turn, size] of sizes.entries()) {
      const bytes = pattern(size, turn)
      await filesystem.writeFile("/work/file", bytes)
      expect(Bun.hash((await filesystem.readFile("/work/file")) ?? "")).toBe(Bun.hash(bytes))
      expect((await filesystem.stat("/work/file"))?.size).toBe(size)
    }
  })
  test("calls that run together see whole contents only", async () => {
    const { filesystem } = await start({ disk })
    const both = [pattern(300_000, 1), pattern(900_000, 2)]
    const hashes = both.map((bytes) => Bun.hash(bytes))
    // The first of them cuts it off while the next one writes past that.
    await filesystem.writeFile("/work/file", both[1]!)
    const work = Array.from({ length: 12 }, async (_, turn) => {
      if (turn % 3 === 0) return filesystem.writeFile("/work/file", both[(turn / 3) % 2]!)
      const found = await filesystem.readFile("/work/file")
      expect(hashes).toContain(Bun.hash(found!))
    })
    await Promise.all(work)
    expect(hashes).toContain(Bun.hash((await filesystem.readFile("/work/file"))!))
  })
})
test("a read is of one moment, also when a program writes in the middle of it", async () => {
  const { filesystem, files, others } = await start()
  const [old, next] = [pattern(MIB, 1), pattern(MIB, 2)]
  await filesystem.writeFile("/work/file", old)
  const read = files.read.bind(files)
  Object.assign(files, {
    read: (...given: Parameters<Files["read"]>): number => {
      const count = read(...given)
      Object.assign(files, { read })
      others.putNow("/work/file", next)
      return count
    },
  })
  expect(Bun.hash((await filesystem.readFile("/work/file"))!)).toBe(Bun.hash(next))
})
test("content belongs to the call from its start on", async () => {
  const { filesystem } = await start()
  const bytes = bytesOf("as it was")
  const write = filesystem.writeFile("/work/file", bytes)
  bytes.fill(0)
  await write
  expect(await filesystem.readText("/work/file")).toBe("as it was")
  const expected = bytesOf("as it was")
  const change = filesystem.writeFile("/work/file", "next", { ifContent: expected })
  expected.fill(0)
  await change
  expect(await filesystem.readText("/work/file")).toBe("next")
})

test("new files and directories belong to the programs' user", async () => {
  const { filesystem, files } = await start()
  const stat = newStat()
  const whose = (path: string): readonly number[] => {
    expect(files.stat(ROOT_INO, path, true, stat)).toBe(0)
    return [stat.uid, stat.gid, stat.mode]
  }
  await filesystem.writeFile("/work/a/file", "x")
  await filesystem.writeFile("/opt/tool/bin", "x", { mode: 0o755 })
  await filesystem.mkdirp("/srv/deep/er")
  expect(whose("/work/a")).toEqual([USER, USER, 0o755])
  expect(whose("/work/a/file")).toEqual([USER, USER, 0o644])
  expect(whose("/opt/tool/bin")).toEqual([USER, USER, 0o755])
  for (const path of ["/opt", "/opt/tool", "/srv", "/srv/deep", "/srv/deep/er"])
    expect(whose(path)).toEqual([USER, USER, 0o755])
  // Only root can make something in this one.
  files.actFor(0, 0)
  expect(files.mkdir(ROOT_INO, "/system", 0o755)).toBe(0)
  await filesystem.writeFile("/system/file", "x")
  await filesystem.mkdirp("/system/directory")
  expect(whose("/system/file")).toEqual([USER, USER, 0o644])
  expect(whose("/system/directory")).toEqual([USER, USER, 0o755])
})
test("a file that is there keeps its number, mode, owner and other names", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/file", "first and longer", { mode: 0o600 })
  files.actFor(0, 0)
  expect(files.link(ROOT_INO, "/work/file", ROOT_INO, "/work/other")).toBe(0)
  const before = await filesystem.stat("/work/file")
  await filesystem.writeFile("/work/file", "second", { mode: 0o644 })
  const after = await filesystem.stat("/work/file")
  expect([after?.ino, after?.mode, after?.nlink]).toEqual([before!.ino, 0o600, 2])
  expect(await filesystem.readText("/work/other")).toBe("second")
})
test("modes count for the page as for a program, but what the system has is the page's too", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/secret", "x", { mode: 0 })
  expect(await errnoOf(filesystem.readFile("/work/secret"))).toBe(Errno.EACCES)
  expect(await errnoOf(filesystem.writeFile("/work/secret", "y"))).toBe(Errno.EACCES)
  await filesystem.chmod("/work/secret", 0o200)
  await filesystem.writeFile("/work/secret", "y")
  await filesystem.chmod("/work/secret", 0o400)
  expect(await filesystem.readText("/work/secret")).toBe("y")
  // A file can be written in a directory that takes no new ones.
  await filesystem.writeFile("/work/shut/file", "x")
  await filesystem.chmod("/work/shut", 0o500)
  await filesystem.writeFile("/work/shut/file", "y")
  expect(await errnoOf(filesystem.writeFile("/work/shut/new", "x"))).toBe(Errno.EACCES)
  await filesystem.chmod("/work/shut", 0o600)
  expect(await errnoOf(filesystem.readFile("/work/shut/file"))).toBe(Errno.EACCES)
  files.putNow("/etc/system", bytesOf("root's"), 0o600)
  expect(await filesystem.readText("/etc/system")).toBe("root's")
  await filesystem.writeFile("/etc/system", "the page's")
  const stat = newStat()
  files.stat(ROOT_INO, "/etc/system", true, stat)
  expect([stat.uid, stat.mode]).toEqual([0, 0o600])
})

test("a path that no file can have leaves nothing behind", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/plain", "x")
  const cases: readonly (readonly [string, ErrnoCode])[] = [
    ["/work/new/", Errno.EISDIR],
    ["/work/fresh/file/", Errno.ENOENT],
    ["/work/new/.", Errno.ENOENT],
    ["/work/missing/../x", Errno.ENOENT],
    ["/work/plain/child", Errno.ENOTDIR],
    ["/work", Errno.EISDIR],
    ["/", Errno.EISDIR],
    ["/work/\ud800", Errno.EINVAL],
    [`/work/${"n".repeat(256)}`, Errno.ENAMETOOLONG],
  ]
  for (const [path, errno] of cases) {
    const error = await filesystem.writeFile(path, "x").catch((reason: unknown) => reason)
    expect([path, error instanceof VfsErrnoError && error.errno]).toEqual([path, errno])
  }
  expect(await filesystem.listFiles("/work")).toEqual(["/work/plain"])
  expect(Array.from((await children(filesystem, "/work")).keys())).toEqual(["plain"])
  await filesystem.writeFile("/work/a/./nested/file", "x")
  expect(await filesystem.listFiles("/work/a")).toEqual(["/work/a/nested/file"])
})
async function children(
  filesystem: FileRuntime["filesystem"],
  path: string,
): Promise<ReadonlyMap<string, unknown>> {
  const found = await filesystem.lookup(path)
  if (found?.kind !== "dir") throw new Error(`${path} is no directory`)
  return found.children
}
test("exclusive takes only a name that is free", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/lock", "mine", { exclusive: true })
  files.symlink("/work/nowhere", ROOT_INO, "/work/dangling")
  for (const path of ["/work/lock", "/work/dangling", "/work", "/work/", "/work/.", "/"])
    expect([path, await errnoOf(filesystem.writeFile(path, "x", { exclusive: true }))]).toEqual([
      path,
      Errno.EEXIST,
    ])
  expect(await filesystem.readText("/work/lock")).toBe("mine")
  expect(await filesystem.stat("/work/nowhere")).toBeUndefined()
  await filesystem.writeFile("/work/dangling", "through the link")
  expect(await filesystem.readText("/work/nowhere")).toBe("through the link")
})

test("options that make no sense are refused before anything happens", async () => {
  const { filesystem } = await start()
  const refused: readonly (readonly [object, typeof RangeError | typeof TypeError])[] = [
    [{ mode: 0o1000 }, RangeError],
    [{ mode: -1 }, RangeError],
    [{ mode: 1.5 }, RangeError],
    [{ mode: "644" }, TypeError],
    [{ ifContent: "text" }, TypeError],
    [{ ifContent: pattern(1), exclusive: true }, TypeError],
    [{ ifContent: pattern(1), mode: 0o644 }, TypeError],
    [[], TypeError],
  ]
  for (const [options, kind] of refused)
    await expect(filesystem.writeFile("/work/file", "x", options)).rejects.toBeInstanceOf(kind)
  await expect(filesystem.chmod("/work", 0o10000)).rejects.toBeInstanceOf(RangeError)
  expect(await filesystem.stat("/work/file")).toBeUndefined()
})
test("a limit stops a file that is too large before it is read", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", pattern(100))
  expect((await filesystem.readFile("/work/file", { maxBytes: 100 }))?.length).toBe(100)
  const error = await filesystem
    .readFile("work/file", { maxBytes: 99 })
    .catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(FileSizeLimitError)
  expect(error).toMatchObject({ path: "/work/file", size: 100, maxBytes: 99 })
  for (const maxBytes of [-1, 0.5, NaN])
    await expect(filesystem.readFile("/work/file", { maxBytes })).rejects.toBeInstanceOf(RangeError)
  expect(await filesystem.readFile("/work/missing", { maxBytes: 0 })).toBeUndefined()
})
test("a directory has no contents, which is not the same as no file", async () => {
  const { filesystem } = await start()
  await filesystem.mkdirp("/work/full/deep")
  for (const path of ["/", "/work", "/work/full", "/work/full/"]) {
    expect([path, await errnoOf(filesystem.readFile(path))]).toEqual([path, Errno.EISDIR])
    expect([path, await errnoOf(filesystem.readText(path, { maxBytes: 0 }))]).toEqual([
      path,
      Errno.EISDIR,
    ])
  }
  expect(await filesystem.readFile("/work/missing")).toBeUndefined()
})
test("a name has one spelling, and with another one nothing is made", async () => {
  const { filesystem } = await start()
  const wrong = ["\udcc3\udca9", "\udcef\udcbf\udcbd", "\udc41", "\ud800"]
  for (const name of wrong) {
    for (const call of [
      filesystem.writeFile(`/work/on-the-way/${name}`, "x"),
      filesystem.mkdirp(`/work/on-the-way/${name}`),
      filesystem.readFile(`/work/${name}`),
      filesystem.move("/work", `/${name}`),
    ].map(errnoOf))
      expect(await call).toBe(Errno.EINVAL)
  }
  expect(await filesystem.lookup("/work/on-the-way")).toBeUndefined()
})
test("a signal stops a read", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/file", pattern(MIB))
  const reason = new Error("not needed")
  await expect(
    filesystem.readFile("/work/file", { signal: AbortSignal.abort(reason) }),
  ).rejects.toBe(reason)
  const stop = new AbortController()
  const read = filesystem.readFile("/work/file", { signal: stop.signal })
  stop.abort(reason)
  await expect(read).rejects.toBe(reason)
  // In the middle of it.
  const late = new AbortController()
  const readOn = files.read.bind(files)
  Object.assign(files, {
    read: (...given: Parameters<Files["read"]>): number => {
      late.abort(reason)
      return readOn(...given)
    },
  })
  await expect(filesystem.readFile("/work/file", { signal: late.signal })).rejects.toBe(reason)
})

test("files that are made when somebody reads them, devices and programs", async () => {
  const tool = pattern(70_000)
  const { filesystem } = await start({ tool })
  expect(await filesystem.readText("/proc/meminfo")).toStartWith("MemTotal:")
  const { length } = (await filesystem.readText("/proc/cpuinfo"))!
  expect((await filesystem.readText("/proc/cpuinfo", { maxBytes: length }))?.length).toBe(length)
  await expect(
    filesystem.readFile("/proc/cpuinfo", { maxBytes: length - 1 }),
  ).rejects.toBeInstanceOf(FileSizeLimitError)
  expect(await filesystem.readFile("/dev/null")).toEqual(new Uint8Array(0))
  expect(await filesystem.readFile("/dev/zero")).toEqual(new Uint8Array(0))
  expect(await errnoOf(filesystem.writeFile("/dev/null", "x"))).toBe(Errno.ENOTSUP)
  expect(await filesystem.readFile("/bin/tool")).toEqual(tool)
  await filesystem.writeFile("/bin/tool", "mine")
  expect(await filesystem.readText("/bin/tool")).toBe("mine")
})
test("names of any bytes can be written, listed and read", async () => {
  const { filesystem } = await start()
  const names = ["\ufeffbom", "caf\u00e9", "\u{1f9c7}", "raw\udcff\udc80", "new\nline"]
  for (const name of names) await filesystem.writeFile(`/work/${name}`, name.slice(0, 2))
  expect(await filesystem.listFiles("/work")).toEqual(names.map((name) => `/work/${name}`))
  expect(Array.from((await children(filesystem, "/work")).keys())).toEqual(names)
  for (const name of names)
    expect((await filesystem.resolvePath(`/work/./${name}`))?.path).toBe(`/work/${name}`)
})

test("a file keeps what it has when there is no room for more", async () => {
  const { filesystem } = await start({ pages: 512 })
  const kept = pattern(100_000)
  await filesystem.writeFile("/work/file", kept)
  const much = new Uint8Array(4 * MIB)
  expect(await errnoOf(filesystem.writeFile("/work/file", much))).toBe(Errno.ENOSPC)
  expect(await filesystem.readFile("/work/file")).toEqual(kept)
  expect(await errnoOf(filesystem.writeFile("/work/new/one", much))).toBe(Errno.ENOSPC)
  expect(await filesystem.listFiles("/work")).toEqual(["/work/file"])
  // The room is there again.
  await filesystem.writeFile("/work/new/one", pattern(500_000))
})

test("contents change only when they are as expected", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/file", "one")
  files.symlink("/work/file", ROOT_INO, "/work/link")
  const change = (path: string, from: string, to: string): Promise<unknown> =>
    errnoOf(filesystem.writeFile(path, to, { ifContent: bytesOf(from) }))
  const { ino } = (await filesystem.stat("/work/file"))!
  expect(await change("/work/file", "one", "two")).toEqual({ answer: undefined })
  expect((await filesystem.stat("/work/file"))?.ino).toBe(ino)
  for (const [path, from] of [
    ["/work/file", "one"],
    ["/work/file", "tw"],
    ["/work/link", "two"],
    ["/work/missing", ""],
    ["/work", ""],
    // A slash at the end asks for a directory.
    ["/work/file/", "two"],
    ["/work/link/", "two"],
    ["/work/missing/", ""],
  ] as const)
    expect([path, await change(path, from, "three")]).toEqual([path, Errno.EAGAIN])
  for (const path of ["/work/file/below", "/work/file/below/"])
    expect([path, await change(path, "two", "three")]).toEqual([path, Errno.ENOTDIR])
  expect(await filesystem.readText("/work/file")).toBe("two")
  expect(await change("/work/file", "two", "")).toEqual({ answer: undefined })
  expect(await change("/work/file", "", "")).toEqual({ answer: undefined })
  expect(await change("/work/file", "", "three")).toEqual({ answer: undefined })
  expect(await filesystem.readText("/work/file")).toBe("three")
})
test("of many who change the same contents, one wins", async () => {
  const { filesystem } = await start({ disk: Disk.FORGETFUL })
  await filesystem.writeFile("/work/count", "0")
  for (let turn = 0; turn < 5; turn++) {
    const ifContent = bytesOf(String(turn))
    const all = await Promise.all(
      Array.from({ length: 6 }, () =>
        errnoOf(filesystem.writeFile("/work/count", String(turn + 1), { ifContent })),
      ),
    )
    expect(all.filter((errno) => errno !== Errno.EAGAIN)).toEqual([{ answer: undefined }])
  }
  expect(await filesystem.readText("/work/count")).toBe("5")
})
test("a program that writes between the look and the change is not overwritten", async () => {
  const { filesystem, files, others } = await start()
  await filesystem.writeFile("/work/file", "one")
  const read = files.read.bind(files)
  // The page has compared the old contents by then.
  const meanwhile = (handle: number, into: Uint8Array, at: number): number => {
    const count = read(handle, into, at)
    const own = others.open(ROOT_INO, "/work/file", OpenFlag.WRITE, 0)
    others.write(own, bytesOf("own"), 0)
    others.close(own)
    return count
  }
  Object.assign(files, { read: meanwhile })
  const ifContent = bytesOf("one")
  expect(await errnoOf(filesystem.writeFile("/work/file", "two", { ifContent }))).toBe(Errno.EAGAIN)
  others.actFor(0, 0)
  others.putNow("/work/file", ifContent)
  expect(await filesystem.remove("/work/file", { ifContent })).toBe(false)
  Object.assign(files, { read })
  expect(await filesystem.readText("/work/file")).toBe("own")
})
test("what a program appends right after a conditional change stays", async () => {
  const { filesystem, files, others } = await start()
  const { write, truncate } = {
    write: files.write.bind(files),
    truncate: files.truncate.bind(files),
  }
  let isAppended = false
  // Right after the first step that changes the file.
  const append = (result: number): number => {
    if (isAppended) return result
    isAppended = true
    const own = others.open(ROOT_INO, "/work/log", OpenFlag.WRITE, 0)
    others.write(own, bytesOf("own"), -1)
    others.close(own)
    return result
  }
  for (const text of ["", "12"]) {
    await filesystem.writeFile("/work/log", "12345")
    isAppended = false
    Object.assign(files, {
      write: (...given: Parameters<Files["write"]>) => append(write(...given)),
      truncate: (...given: Parameters<Files["truncate"]>) => append(truncate(...given)),
    })
    await filesystem.writeFile("/work/log", text, { ifContent: bytesOf("12345") })
    Object.assign(files, { write, truncate })
    expect(await filesystem.readText("/work/log")).toBe(`${text}own`)
  }
})
test("a file goes away only when it has the expected contents", async () => {
  const { filesystem, files } = await start()
  await filesystem.writeFile("/work/file", "one")
  files.symlink("/work/file", ROOT_INO, "/work/link")
  const remove = (path: string, text: string): Promise<boolean> =>
    filesystem.remove(path, { ifContent: bytesOf(text) })
  expect(await remove("/work/file", "two")).toBe(false)
  expect(await remove("/work/link", "one")).toBe(false)
  expect(await remove("/work/missing", "")).toBe(false)
  expect(await remove("/work", "")).toBe(false)
  expect(await remove("/work/file/", "one")).toBe(false)
  expect(await remove("/work/link/", "one")).toBe(false)
  expect(await remove("/work/file", "one")).toBe(true)
  expect(await filesystem.lookup("/work/file")).toBeUndefined()
  const wrong = { ifContent: "one" } as unknown as { ifContent: Uint8Array }
  await expect(filesystem.remove("/work/link", wrong)).rejects.toBeInstanceOf(TypeError)
})
