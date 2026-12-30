/** Open files of a folder: positions, duplicates, and what others do to the file meanwhile. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { OpenFile } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { isDirty } from "../../../../../kernel/tables/disk.ts"
import { APPENDING } from "../../beside.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import { bytesOf, endAll, read, start, textOf, visible, write } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

/** The next bytes, at most so many. */
async function take(file: OpenFile, most: number, offset?: bigint): Promise<string> {
  const into = new Uint8Array(most)
  const count = await file.read(into, offset === undefined ? {} : { offset })
  return textOf(into.subarray(0, count))
}

test("duplicates share their position, and each is closed for itself", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  const file = await root.open("a", { access: "readwrite", create: true })
  const other = await file.duplicate()
  await file.write(bytesOf("0123"))
  await other.write(bytesOf("4567"))
  expect(await file.seek(-3n, "current")).toBe(5n)
  expect(await take(other, 2)).toBe("56")
  expect(await take(file, 10)).toBe("7")
  expect(await take(file, 10)).toBe("")
  // A place of its own moves nobody.
  expect(await take(file, 2, 1n)).toBe("12")
  await file.write(bytesOf("XY"), { offset: 0n })
  expect(await other.seek(0n, "current")).toBe(8n)
  expect(await other.seek(2n, "end")).toBe(10n)
  await file.close()
  await file.close()
  expect(await errnoOf(file.read(new Uint8Array(1)))).toBe(Errno.EBADF)
  expect(await errnoOf(file.stat())).toBe(Errno.EBADF)
  expect(await errnoOf(file.duplicate())).toBe(Errno.EBADF)
  await other.write(bytesOf("!"))
  await other.close()
  expect(await read(root, "a")).toBe("XY234567\0\0!")
})
test("to write nothing changes nothing, and moves nobody", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  for (const append of [false, true]) {
    await write(root, "a", "seed")
    const file = await root.open("a", { access: "readwrite", append, sync: append })
    await file.seek(1n, "start")
    const before = await file.stat()
    expect(await file.write(new Uint8Array())).toBe(0)
    expect(await file.write(new Uint8Array(), { offset: 10n })).toBe(0)
    expect(await file.stat()).toEqual(before)
    expect(await take(file, 1)).toBe("e")
    await file.close()
  }
})
test("an open file stays the same one when its name goes to another", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await write(root, "a", "old")
  const file = await root.open("a", { access: "readwrite" })
  await root.replaceFile("a", bytesOf("new"), visible("1"))
  expect(await take(file, 10)).toBe("old")
  await file.write(bytesOf(" and more"))
  expect((await file.stat()).nlink).toBe(0n)
  // It is not one of the folder's names, so it may stay open longer.
  await root.close()
  expect(await take(file, 20, 0n)).toBe("old and more")
  await file.close()
  expect(await filesystem.readText("/a")).toBe("new")
})
test("what a file is opened for is all that it can be used for", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await write(root, "a", "abc")
  await root.mkdir("dir")
  await root.symlink("a", "link")
  const reader = await root.open("a", { access: "read" })
  expect(await errnoOf(reader.write(bytesOf("x")))).toBe(Errno.EBADF)
  expect(await errnoOf(reader.truncate(0n))).toBe(Errno.EBADF)
  expect(await errnoOf(reader.read(new Uint8Array(1), { offset: -1n }))).toBe(Errno.EINVAL)
  expect(await errnoOf(reader.seek(-4n, "end"))).toBe(Errno.EINVAL)
  const writer = await root.open("a", { access: "write" })
  expect(await errnoOf(writer.read(new Uint8Array(1)))).toBe(Errno.EBADF)
  const place = await root.open("a", { access: "path" })
  expect(await errnoOf(place.read(new Uint8Array(1)))).toBe(Errno.EBADF)
  expect((await place.stat()).size).toBe(3n)
  const itself = await root.open("link", { access: "path", noFollow: true })
  expect(await itself.stat()).toMatchObject({ kind: "symlink", size: 1n })
  await Promise.all([reader, writer, place, itself].map((file) => file.close()))

  const refused = [
    [root.open("missing", { access: "read" }), Errno.ENOENT],
    [root.open("dir", { access: "write" }), Errno.EISDIR],
    [root.open("a", { access: "read", directory: true }), Errno.ENOTDIR],
    [root.open("a/", { access: "read" }), Errno.ENOTDIR],
    [root.open("new/", { access: "write", create: true }), Errno.EISDIR],
    [root.open("a", { access: "write", create: true, exclusive: true }), Errno.EEXIST],
    [root.open("link", { access: "write" }), Errno.ELOOP],
    [root.open("link", { access: "read", noFollow: true }), Errno.ELOOP],
    [root.open("a", { access: "read", truncate: true }), Errno.EINVAL],
    [root.open("new", { access: "write", create: true, mode: 0o10000 }), Errno.EINVAL],
    [root.open("", { access: "read" }), Errno.ENOENT],
    [root.open("a\0b", { access: "read" }), Errno.EINVAL],
  ] as const
  expect(await Promise.all(refused.map(([work]) => errnoOf(work)))).toEqual(
    refused.map(([, errno]) => errno),
  )
  const through = await root.open("link", { access: "write", noFollow: false, append: true })
  await through.write(bytesOf("d"))
  await through.close()
  expect(await read(root, "a")).toBe("abcd")
  expect(await root.unlink("new")).toBe(false)
})
test("many writes at once come one after another, and none is lost", async () => {
  const { filesystem } = await start({ disk: Disk.FORGETFUL })
  const root = await filesystem.root("/")
  const one = await root.open("a", { access: "readwrite", create: true })
  const other = await one.duplicate()
  // Some take more than one step, and others could come in between.
  const parts = [30_000, 600_000, 300_000, 1, 500_000, 20_000].map((length, i) =>
    String.fromCharCode(97 + i).repeat(length),
  )
  await Promise.all(parts.map((part, i) => (i % 2 === 0 ? one : other).write(bytesOf(part))))
  expect(await read(root, "a", 2 ** 21)).toBe(parts.join(""))
  await one.seek(0n, "start")
  const taken = await Promise.all(
    parts.map(({ length }, i) => take(i % 2 === 0 ? other : one, length)),
  )
  expect(taken).toEqual(parts)
  // The bytes that count are those of the call.
  const bytes = bytesOf("mine")
  const written = one.write(bytes, { offset: 0n })
  bytes.fill(0)
  await written
  expect(await take(one, 4, 0n)).toBe("mine")
  await Promise.all([one.close(), other.close()])
})
test("two who add to a file each add at its end", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/log", "")
  const root = await filesystem.root("/work")
  const file = await root.open("log", { access: "write", append: true })
  const { user } = beside
  const log = user.open("/work/log", APPENDING)
  for (const line of ["1", "2", "3"]) {
    await file.write(bytesOf(line))
    expect(user.writeTo(log, bytesOf("-"))).toBe(1)
  }
  expect(user.close(log)).toBe(0)
  await file.close()
  expect(await read(root, "log")).toBe("1-2-3-")
})
test("a write that is asked to be durable is on the disk when it is done", async () => {
  const { filesystem, files } = await start({ disk: Disk.CALM })
  const root = await filesystem.root("/")
  const file = await root.open("a", { access: "write", create: true, sync: true })
  await file.write(bytesOf("x"))
  expect(isDirty(files.w)).toBe(false)
  await file.truncate(0n)
  expect(isDirty(files.w)).toBe(false)
  expect(await file.sync()).toMatchObject({ kind: "durable", volume: "0" })
  await file.close()
})
test("a program of the system image is read and changed like any other file", async () => {
  const { filesystem } = await start({ tool: bytesOf("the tool of the image") })
  const root = await filesystem.root("/bin")
  const reader = await root.open("tool", { access: "read" })
  expect(await take(reader, 8)).toBe("the tool")
  expect(await take(reader, 8)).toBe(" of the ")
  expect(await read(root, "tool")).toBe("the tool of the image")
  const file = await root.open("tool", { access: "write" })
  await file.write(bytesOf("THE"))
  expect(await take(reader, 8, 0n)).toBe("THE tool")
  await file.truncate(8n)
  await Promise.all([reader.close(), file.close()])
  expect(await read(root, "tool")).toBe("THE tool")
})
test("a revision has the bytes that it was opened with, or says that they are gone", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await write(root, "a", "one")
  const reader = await root.openRevision("a")
  expect(reader.size).toBe(3n)
  const into = new Uint8Array(8)
  expect(await reader.read(into, 1n)).toBe(2)
  // Other modes and names are no other contents.
  await root.chmod("a", 0o600)
  await root.rename("a", "b")
  expect(await reader.read(into, 0n)).toBe(3)
  await write(root, "b", "two")
  expect(await errnoOf(reader.read(into, 0n))).toBe(Errno.ESTALE)
  await reader.close()
  expect(await errnoOf(reader.read(into, 0n))).toBe(Errno.EBADF)
  expect(await errnoOf(root.openRevision("."))).toBe(Errno.EISDIR)
})
test("a file that is too large to be read at once says so", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await write(root, "a", "12345")
  expect(textOf((await root.readFile("a", { maxBytes: 5 })).bytes)).toBe("12345")
  expect(await errnoOf(root.readFile("a", { maxBytes: 4 }))).toBe(Errno.ERANGE)
  for (const maxBytes of [-1, 0.5, Number.NaN, 2 ** 40])
    expect(await errnoOf(root.readFile("a", { maxBytes }))).toBe(Errno.EINVAL)
  await write(root, "empty", "")
  expect((await root.readFile("empty", { maxBytes: 0 })).bytes).toHaveLength(0)
  expect(await errnoOf(root.readFile("."))).toBe(Errno.EISDIR)
})
test("a whole file is read once more when it changes meanwhile, and not for ever", async () => {
  const { filesystem, files, beside } = await start()
  const root = await filesystem.root("/")
  await write(root, "a", "0")
  const { read: readStore } = files
  let changes = 1
  files.read = (handle, into, from) => {
    const count = readStore.call(files, handle, into, from)
    if (changes-- > 0) beside.root.put("/a", bytesOf(`${changes}`))
    return count
  }
  expect(await read(root, "a")).toBe("0")
  changes = 10
  expect(await errnoOf(root.readFile("a"))).toBe(Errno.ESTALE)
  files.read = readStore
})

test("a short first step of a long write reserves only the bytes it writes", async () => {
  const { filesystem } = await start({ disk: Disk.CALM, pages: 512 })
  const root = await filesystem.root("/")
  const file = await root.open("split", { access: "readwrite", create: true })
  const data = new Uint8Array(256 * 1024).fill(1)
  expect(await file.write(data)).toBe(data.length)
  expect(await file.seek(0n, "current")).toBe(BigInt(data.length))
  expect((await root.readFile("split")).bytes).toEqual(data)
})
