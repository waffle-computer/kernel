/** No path, link or mount leads out of a folder. */
import { afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { ROOT_INO } from "../../../core.ts"
import { errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import {
  asRoot,
  bytesOf,
  endAll,
  mountAt,
  names,
  read,
  start,
  textOf,
  visible,
  write,
} from "./product.ts"

afterEach(endAll)

/** The same names in the folder and outside of it. */
async function twice(): Promise<{ all: FileRuntime; top: RootedFilesystem }> {
  const all = await start()
  const top = await all.filesystem.root("/")
  for (const place of ["/", "/proj/"]) {
    await top.mkdir(`${place}outside/dir`, { recursive: true })
    await write(top, `${place}outside/file`, place === "/" ? "secret" : "own")
  }
  return { all, top }
}

test("absolute links and `..` begin at the folder and stay in it", async () => {
  const { all, top } = await twice()
  const proj = await all.filesystem.root("/proj")
  await proj.symlink("/outside/file", "absolute")
  await proj.symlink("../../../outside/file", "up")
  await proj.symlink("outside/../../../outside/./file", "around")
  await proj.symlink("/", "top")
  for (const path of ["absolute", "up", "around", "/../../outside/file", "top/outside/file"])
    expect([path, await read(proj, path)]).toEqual([path, "own"])
  await proj.mkdir("../../new")
  await write(proj, "top/../new/file", "x")
  expect(await names(top, "/proj/new")).toEqual(["file"])
  expect(await read(top, "/outside/file")).toBe("secret")
  expect((await proj.stat("..")).ino).toBe((await proj.stat(".")).ino)
})
test("the default is to follow links. A folder can refuse some, or all", async () => {
  const { all } = await twice()
  const loose = await all.filesystem.root("/proj")
  await loose.symlink("outside", "relative")
  await loose.symlink("/outside", "absolute")
  await loose.symlink("relative/file", "file")
  await loose.symlink("..", "outside/dir/up")
  const some = await all.filesystem.root("/proj", { absoluteSymlinks: "reject" })
  expect(await read(some, "relative/file")).toBe("own")
  expect(await errnoOf(some.stat("absolute/file"))).toBe(Errno.EACCES)

  const strict = await all.filesystem.root("/proj", { symlinks: "reject" })
  const refused: readonly ((path: string) => Promise<unknown>)[] = [
    (path) => strict.stat(path),
    (path) => strict.readFile(path),
    (path) => strict.open(path, { access: "read" }),
    (path) => strict.openRevision(path),
    (path) => strict.chmod(path, 0o600),
  ]
  for (const path of ["file", "relative/file", "outside/dir/up/file"])
    for (const call of refused) expect(await errnoOf(call(path))).toBe(Errno.ELOOP)
  const way = "relative/new"
  const changes = [
    strict.rename("relative/file", "moved"),
    strict.rename("outside/file", way),
    strict.open(way, { access: "write", create: true }),
    strict.mkdir("relative/new/deep", { recursive: true }),
    strict.unlink("relative/file"),
    strict.replaceFile(way, bytesOf("x"), visible("1")),
    strict.replaceFile("file", bytesOf("x"), { ...visible("2"), followFinalSymlink: true }),
    loose.linkFrom(strict, "relative/file", "linked"),
    names(strict, "relative"),
  ]
  expect(await Promise.all(changes.map(errnoOf))).toEqual(changes.map(() => Errno.ELOOP))
  expect(await names(strict, "outside")).toEqual(["dir", "file"])
  // The link itself is only a name.
  expect((await strict.stat("file", { follow: false })).kind).toBe("symlink")
  expect(textOf(await strict.readlink("file"))).toBe("relative/file")
  await strict.rename("file", "other")
  expect(await strict.unlink("other")).toBe(true)
  expect(await strict.unlink("relative", { recursive: true })).toBe(true)
  expect(await names(strict, ".")).toEqual(["absolute", "outside"])
  await loose.symlink("/proj", "way")
  await expect(all.filesystem.root("/proj/way", { symlinks: "reject" })).rejects.toMatchObject({
    errno: Errno.ELOOP,
  })
})
test("links that lead in a circle or nowhere say so", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await root.symlink("b", "a")
  await root.symlink("a", "b")
  expect(await errnoOf(root.stat("a"))).toBe(Errno.ELOOP)
  await root.symlink("missing/deeper", "nowhere")
  expect(await errnoOf(root.stat("nowhere"))).toBe(Errno.ENOENT)
  expect(await errnoOf(root.mkdir("nowhere/x", { recursive: true }))).toBe(Errno.ENOENT)
  expect(await errnoOf(root.unlink("missing/x"))).toBe(Errno.ENOENT)
  expect(await root.unlink("missing/x", { recursive: true })).toBe(false)
  await write(root, "file", "x")
  expect(await errnoOf(root.unlink("file/x", { recursive: true }))).toBe(Errno.ENOTDIR)
})
test("another volume in the folder is not reached, and its place stays", async () => {
  const all = await start()
  const top = await all.filesystem.root("/")
  await top.mkdir("proj/tree", { recursive: true })
  const files = Array.from({ length: 20 }, (_, number) => `file ${number}`)
  for (const name of files) await write(top, `proj/tree/${name}`, "x")
  // The files come first, so they are the first to go when nobody has looked further.
  await top.mkdir("proj/tree/deep")
  await mountAt(all.files, "/proj/tree/deep/disk")
  await asRoot(all.files, () => all.files.symlink("tree/deep/disk", ROOT_INO, "/proj/way"))
  const proj = await all.filesystem.root("/proj")
  const disk = "tree/deep/disk"
  for (const path of [disk, `${disk}/x`, "way", "way/x"])
    expect([path, await errnoOf(proj.stat(path))]).toEqual([path, Errno.EXDEV])
  expect(await errnoOf(proj.mkdir(`${disk}/x`))).toBe(Errno.EXDEV)
  expect(await errnoOf(proj.rename("tree/file 0", `${disk}/x`))).toBe(Errno.EXDEV)
  const busy = [
    proj.rename(disk, "moved"),
    proj.rmdir(disk),
    proj.unlink(disk),
    proj.unlink("tree", { recursive: true }),
    proj.unlink(disk, { recursive: true }),
    proj.replaceFile(disk, bytesOf("x"), visible("1")),
  ]
  expect(await Promise.all(busy.map(errnoOf))).toEqual(busy.map(() => Errno.EBUSY))
  // Not even a part of the tree is gone.
  expect(await names(proj, "tree")).toEqual(["deep", ...files].toSorted())
  // A folder in the other volume works like any other.
  const inside = await all.filesystem.root("/proj/tree/deep/disk")
  await inside.replaceFile("x", bytesOf("there"), visible("1"))
  expect(await read(inside, "x")).toBe("there")
  expect(await errnoOf(proj.linkFrom(inside, "x", "x"))).toBe(Errno.EXDEV)
  expect(inside.volume).not.toBe(proj.volume)
})
test("a tree goes with its links, and what they lead to stays", async () => {
  const { all, top } = await twice()
  const proj = await all.filesystem.root("/proj")
  await proj.mkdir("tree/deep/deeper", { recursive: true })
  await write(proj, "tree/file", "x")
  await proj.symlink("../outside", "tree/out")
  await proj.symlink("/outside", "tree/deep/out")
  await proj.symlink("..", "tree/deep/deeper/up")
  expect(await errnoOf(proj.unlink("tree/out/file", { recursive: true }))).toBe(Errno.ELOOP)
  expect(await errnoOf(proj.unlink("tree/out/", { recursive: true }))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(proj.unlink("tree/file/", { recursive: true }))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(proj.unlink(".", { recursive: true }))).toBe(Errno.EINVAL)
  expect(await proj.unlink("tree/out", { recursive: true })).toBe(true)
  expect(await proj.unlink("tree", { recursive: true })).toBe(true)
  expect(await names(proj, ".")).toEqual(["outside"])
  expect(await names(proj, "outside")).toEqual(["dir", "file"])
  expect(await read(top, "/outside/file")).toBe("secret")
})
test("a tree goes also when a directory has more names than are read at once", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await root.mkdir("tree/deep", { recursive: true })
  const many = Array.from({ length: 1_500 }, (_, number) => `tree/deep/${number}`)
  await Promise.all(many.map((path) => root.symlink("x", path)))
  expect(await root.unlink("tree", { recursive: true })).toBe(true)
  expect(await errnoOf(root.stat("tree"))).toBe(Errno.ENOENT)
})
test("what the kernel makes up is no place for files", async () => {
  const { filesystem } = await start()
  const proc = await filesystem.root("/proc")
  expect(await errnoOf(proc.replaceFile("x", bytesOf("x"), visible("1")))).toBe(Errno.ENOTSUP)
  const root = await filesystem.root("/")
  expect(await errnoOf(root.stat("proc/self/fd"))).toBe(Errno.EXDEV)
})
