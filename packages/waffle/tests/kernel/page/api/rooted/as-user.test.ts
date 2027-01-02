/** A page that works in a program's directory can leave the files there for the program. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { USER } from "../../../../../kernel/tables/layout.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { chooseForFile } from "../../../scene.ts"
import { APPENDING } from "../../beside.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import {
  afterCrash,
  bytesOf,
  durable,
  endAll,
  read,
  stageOf,
  start,
  visible,
  write,
} from "./product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const HOME = "/work"
const PROGRAM = { asUser: true, symlinks: "reject" } as const
const OWNER = { uid: USER, gid: USER }

test("a program can keep writing after a conditional replacement and a staged import", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/note", "one", { mode: 0o751 })
  const home = await filesystem.root(HOME, PROGRAM)
  const { version, mode } = await home.stat("note")
  const save = (text: string) =>
    home.replaceFile("note", bytesOf(text), {
      ...visible(text),
      mode,
      ifVersion: version,
      ifSingleLink: true,
    })
  const saved = await save("two")
  expect(await errnoOf(save("stale"))).toBe(Errno.ESTALE)
  expect(await home.stat("note")).toMatchObject({ ...OWNER, mode: 0o751, version: saved.version })
  const stage = await stageOf(home, "data", 0o600)
  await home.replaceFile("import", stage, { ...visible("import"), exclusive: true })
  expect(
    await errnoOf(
      home.replaceFile("import", bytesOf("lost"), {
        ...visible("collision"),
        exclusive: true,
      }),
    ),
  ).toBe(Errno.EEXIST)
  expect(await home.stat("import")).toMatchObject({ ...OWNER, mode: 0o600 })
  for (const path of ["note", "import"]) {
    const fd = beside.user.open("/work/" + path, APPENDING)
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(beside.user.writeTo(fd, bytesOf("!"))).toBe(1)
    expect(beside.user.close(fd)).toBe(0)
  }
  expect(await read(home, "note")).toBe("two!")
  expect(await read(home, "import")).toBe("data!")
})

test("the folder keeps its user for new names and never follows refused links", async () => {
  const { filesystem } = await start()
  const options = { ...PROGRAM, asUser: true }
  const path = bytesOf(HOME)
  const opening = filesystem.root(path, options)
  path.fill(0)
  options.asUser = false
  const home = await opening
  await home.mkdir("one/two", { recursive: true })
  await write(home, "one/two/file", "hello")
  await home.link("one/two/file", "other")
  await home.rename("other", "renamed")
  await home.symlink("one", "link")
  await home.replaceSymlink("next", "one", visible("link"))
  for (const name of ["one", "one/two", "one/two/file", "renamed", "link", "next"])
    expect(await home.stat(name, { follow: false })).toMatchObject(OWNER)
  expect(await errnoOf(home.readFile("link/two/file"))).toBe(Errno.ELOOP)
  expect(await read(home, "renamed")).toBe("hello")
})

test("search and write permissions apply when opening the root and below it", async () => {
  const { filesystem } = await start()
  const system = await filesystem.root(HOME)
  await system.mkdir("private/child", { recursive: true, mode: 0o700 })
  await write(system, "private/child/file", "system")
  expect(await errnoOf(filesystem.root("/work/private/child", PROGRAM))).toBe(Errno.EACCES)
  const home = await filesystem.root(HOME, PROGRAM)
  expect(await errnoOf(home.stat("private/child/file"))).toBe(Errno.EACCES)
  await system.chmod("private", 0o755)
  expect(await errnoOf(home.readFile("private/child/file"))).toBe(Errno.EACCES)
  expect(await errnoOf(home.mkdir("private/new"))).toBe(Errno.EACCES)
  const change = home.replaceFile("private/new", bytesOf("x"), visible("refused"))
  expect(await errnoOf(change)).toBe(Errno.EACCES)
  const child = await filesystem.root("/work/private/child", PROGRAM)
  await system.chmod("private", 0o700)
  expect(await errnoOf(child.stat("."))).toBe(Errno.EACCES)
  expect(await read(system, "private/child/file")).toBe("system")
  expect((await system.stat("private")).uid).toBe(0)
})

test("the same operation cannot be reused as a different user after restart", async () => {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file })
  const home = await filesystem.root(HOME, PROGRAM)
  const publish = (folder: typeof home) =>
    folder.replaceFile("note", bytesOf("one"), durable("save"))
  const saved = await publish(home)
  const next = await afterCrash(file)
  const system = await next.filesystem.root(HOME)
  expect(await errnoOf(publish(system))).toBe(Errno.EINVAL)
  const reopened = await next.filesystem.root(HOME, PROGRAM)
  expect((await publish(reopened)).version).toEqual(saved.version)
  expect(await system.stat("note")).toMatchObject({ ...OWNER, version: saved.version })
})

test("a hard link between folders needs the same user at both ends", async () => {
  const { filesystem } = await start()
  const home = await filesystem.root(HOME, PROGRAM)
  const system = await filesystem.root(HOME)
  await write(home, "note", "text")
  expect(await errnoOf(home.linkFrom(system, "note", "a"))).toBe(Errno.EPERM)
  expect(await errnoOf(system.linkFrom(home, "note", "b"))).toBe(Errno.EPERM)
  const peer = await filesystem.root(HOME, PROGRAM)
  await peer.linkFrom(home, "note", "alias")
  expect(await home.stat("note")).toMatchObject({ ...OWNER, nlink: 2n })
  await home.close()
  expect(await errnoOf(home.stat("note"))).toBe(Errno.EBADF)
})
