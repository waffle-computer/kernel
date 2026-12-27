/** What the page does below a folder with the core in Rust. TypeScript makes none of it. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type { PageFiles } from "../../../kernel/page/page-files.ts"
import type { LockRequest, RootedFilesystem } from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { Files, USER } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { Disk, errnoOf } from "./api/files/file-runtime.ts"
import {
  bytesOf,
  durable,
  endAll,
  names,
  processes,
  read,
  stageOf,
  start,
  textOf,
  visible,
  waiting,
  write,
} from "./api/rooted/product.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
/** The store's calls that look at a file or change one. The page's own files take some of them to Rust before they come here. */
const CALLS = [
  "chmod",
  "chmodOpen",
  "chown",
  "close",
  "fstat",
  "hold",
  "link",
  "mkdir",
  "open",
  "pathNow",
  "pathOf",
  "pend",
  "read",
  "readNext",
  "readdir",
  "readlink",
  "rename",
  "rmdir",
  "seek",
  "stat",
  "symlink",
  "truncate",
  "unlink",
  "utimes",
  "write",
  "writeNext",
] as const
/** As many as a process can have, and some more. */
const [MOST, TOO_MANY] = [1024, 1100] as const
const WHOLE: LockRequest = { style: "flock", type: "exclusive" }
/** A folder in which only root makes names. So the page is root there, also behind its own links. */
const OURS = "/ours"
const RANGE: LockRequest = { style: "posix", type: "exclusive", start: 0n, length: 4n }

const ends: (() => void)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) end()
  await endAll()
})
/** Names each of the calls that these files make in TypeScript from now on. */
function watched(files: PageFiles): () => string[] {
  const spies = CALLS.map((name) => ({ name, spy: spyOn(Files.prototype, name) }))
  ends.push(() => {
    for (const { spy } of spies) spy.mockRestore()
  })
  const isOurs = (made: unknown): boolean => made === files
  return () => spies.filter(({ spy }) => spy.mock.contexts.some(isOurs)).map(({ name }) => name)
}

async function useNames(root: RootedFilesystem): Promise<void> {
  await root.mkdir("a/b", { recursive: true })
  await root.mkdir("empty")
  await write(root, "a/file", "0123456789")
  await root.link("a/file", "a/second")
  await root.symlink("a", "to-a")
  await root.symlink("none", "to-nothing")
  expect(textOf(await root.readlink("to-a"))).toBe("a")
  expect(await names(root, "to-a")).toEqual(["b", "file", "second"])
  expect((await root.stat("to-a/file")).nlink).toBe(2n)
  await root.chmod("to-a/file", 0o4750)
  await root.setTimes("to-a/file", { mtimeNs: 5_000_000_000n })
  expect(await root.stat("a/file")).toMatchObject({ mtimeNs: 5_000_000_000n })
  await root.rename("a/second", "moved")
  const { version } = await root.stat("moved")
  expect(await root.unlink("moved", { ifVersion: version })).toBe(true)
  expect(await root.unlink("moved")).toBe(false)
  await root.rmdir("empty")
  expect(await errnoOf(root.open("to-nothing/x", { access: "read" }))).toBe(Errno.ENOENT)
  expect(await root.unlink("a/b/none/x", { recursive: true })).toBe(false)
}
async function useOpenFiles(root: RootedFilesystem): Promise<void> {
  const file = await root.open("a/file", { access: "readwrite" })
  await file.write(bytesOf("ab"))
  await file.write(bytesOf("yz"), { offset: 8n })
  expect(await file.seek(-3n, "end")).toBe(7n)
  const into = new Uint8Array(10)
  expect(await file.read(into)).toBe(3)
  expect(await file.read(into, { offset: 0n })).toBe(10)
  expect(textOf(into)).toBe("ab234567yz")
  await file.truncate(4n)
  expect(await file.stat()).toMatchObject({ size: 4n })
  const twin = await file.duplicate()
  // The last two are not one owner's, although both are the page's. So they get bytes of their own.
  for (const request of [WHOLE, RANGE, { ...RANGE, style: "ofd", start: 4n } as const])
    await twin.lock(request)
  await twin.close()
  await file.close()
  const revision = await root.openRevision("a/file")
  expect(await revision.read(new Uint8Array(4), 0n)).toBe(4)
  await revision.close()
  expect(await read(root, "a/file")).toBe("ab23")
}
async function replace(root: RootedFilesystem): Promise<void> {
  await root.replaceFile("a/new", bytesOf("one"), { ...durable("1"), mode: 0o6640 })
  expect(await root.stat("a/new")).toMatchObject({ mode: 0o6640 })
  const { version } = await root.stat("a/new")
  const stage = await stageOf(root, "two")
  await root.replaceFile("a/new", stage, { ...visible("2"), ifVersion: version })
  await root.replaceSymlink("a/link", "new", visible("3"))
  expect(await read(root, "a/link")).toBe("two")
  expect(await root.reconcile("1")).toMatchObject({ status: "committed" })
}

testInRust("nothing that the page does below a folder is made in TypeScript", async () => {
  const all = await start({ disk: Disk.CALM })
  const { root: system } = all.beside
  system.mkdir(OURS)
  const inTypeScript = watched(all.files)
  const root = await all.filesystem.root(OURS, { binding: "entry" })
  await useNames(root)
  await useOpenFiles(root)
  await replace(root)
  const pending = { mode: 0o640, size: 3n, sha256: "1".repeat(64) }
  await root.createPending("a/late", pending)
  expect(await root.stat("a/late")).toMatchObject({ pending: true, size: 3n, uid: 0 })
  expect(await root.unlink("a", { recursive: true })).toBe(true)
  await root.close()
  expect(inTypeScript()).toEqual([])
  expect(system.names(OURS).map(({ name }) => name)).toEqual(["to-a", "to-nothing"])
})
testInRust("behind a program's link, what the page makes for later is the user's", async () => {
  const all = await start()
  const { user, system } = all.beside
  expect(system.mkdir(OURS)).toBe(0)
  expect(user.mkdir("/tmp/theirs")).toBe(0)
  expect(user.symlink("theirs", "/tmp/link")).toBe(0)
  expect(user.symlink(OURS, "/tmp/to-ours")).toBe(0)
  const root = await all.filesystem.root("/")
  const pending = { mode: 0o640, size: 3n, sha256: "2".repeat(64) }
  await root.createPending("tmp/link/late", pending)
  await root.createPending("ours/late", pending)
  expect(system.stat("/tmp/theirs/late")).toMatchObject({ uid: USER, gid: USER })
  expect(system.stat(`${OURS}/late`)).toMatchObject({ uid: 0, gid: 0 })
  expect(await errnoOf(root.createPending("tmp/to-ours/other", pending))).toBe(Errno.EACCES)
  await root.replaceFile("tmp/link/file", bytesOf("x"), visible("1"))
  expect(system.stat("/tmp/theirs/file")).toMatchObject({ uid: USER, gid: USER })
  expect(waiting(all)).toEqual([])
})
testInRust("all folders have one process for their open files, and that has a limit", async () => {
  const all = await start()
  const before = processes(all)
  const [root, tmp] = (await Promise.all(
    ["/", "/tmp"].map((path) => all.filesystem.root(path)),
  )) as [RootedFilesystem, RootedFilesystem]
  await write(tmp, "file", "0123456789")
  const open = [await root.open("tmp/file", { access: "readwrite" })]
  const other = await tmp.open("file", { access: "readwrite" })
  await open[0]!.lock(RANGE)
  // Both are the page's, so they are not in each other's way.
  await other.lock(RANGE)
  let errno: unknown
  while (errno === undefined && open.length < TOO_MANY)
    errno = await tmp.open("file", { access: "read" }).then(
      (file) => void open.push(file),
      (error: Error & { errno?: number }) => error.errno ?? error,
    )
  expect(errno).toBe(Errno.EMFILE)
  expect(open.length + 1).toBe(MOST)
  // What it only reads for a moment is open elsewhere.
  expect(await read(tmp, "file")).toBe("0123456789")
  await other.close()
  open.push(await root.open("tmp/file", { access: "read" }))
  await Promise.all(open.map((file) => file.close()))
  expect(processes(all)).toBe(before + 1)
})
