/** Folders of the filesystem for unit tests of products. They are the same ones as in a page. */
import { afterAll, expect, test } from "bun:test"
import { createTestFilesystem } from "../../../../../testing/filesystem.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { fill, optionsFor } from "../late-files/reader.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { bytesOf, durable, names, read, stageOf, visible, write } from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const STORAGES = ["memory", "disk"] as const

test.each(STORAGES)("folders with files in storage %s have their own errors", async (storage) => {
  const filesystem = await createTestFilesystem({ storage })
  const top = await filesystem.root("/")
  await top.mkdir("project/src", { recursive: true })
  await write(top, "secret.txt", "outside")
  const project = await filesystem.root("/project")
  await write(project, "src/main.ts", "main")
  expect(await read(project, "src/main.ts")).toBe("main")
  expect(await names(project, ".")).toEqual(["src"])
  await project.symlink("loop-b", "loop-a")
  await project.symlink("loop-a", "loop-b")
  const { version } = await project.stat("src/main.ts")
  await write(project, "src/main.ts", "changed")
  const refused = [
    project.stat("missing"),
    project.readFile("../secret.txt"),
    project.open("src", { access: "write", create: true, exclusive: true }),
    project.mkdir("src/main.ts/x"),
    project.rmdir("src"),
    project.stat("loop-a"),
    project.unlink("src/main.ts", { ifVersion: version }),
  ]
  expect(await Promise.all(refused.map(errnoOf))).toEqual([
    Errno.ENOENT,
    Errno.ENOENT,
    Errno.EEXIST,
    Errno.ENOTDIR,
    Errno.ENOTEMPTY,
    Errno.ELOOP,
    Errno.ESTALE,
  ])
  // Programs own the top, and the page is root.
  expect(await top.stat(".")).toMatchObject({ uid: 1000, gid: 1000 })
  expect(await top.stat("project")).toMatchObject({ uid: 0, gid: 0 })
  await filesystem.dispose()
})
test("a disk gives receipts for what it has saved, and memory saves nothing", async () => {
  const [memory, disk] = await Promise.all([
    createTestFilesystem(),
    createTestFilesystem({ storage: "disk" }),
  ])
  const root = await disk.root("/")
  const { receipt } = await root.replaceFile("saved", await stageOf(root, "x"), durable("save-1"))
  expect(receipt.operation).toBe("save-1")
  expect(await disk.reconcile(root.volume, "save-1")).toEqual({ status: "committed", receipt })
  expect(await disk.reconcile(root.volume, "never sent")).toEqual({ status: "not-committed" })
  const unsaved = await memory.root("/")
  await unsaved.replaceFile("file", bytesOf("x"), visible("1"))
  expect(await errnoOf(unsaved.replaceFile("file", bytesOf("y"), durable("2")))).toBe(Errno.ENOTSUP)
  expect(await read(unsaved, "file")).toBe("x")
  expect(await memory.reconcile(unsaved.volume, "1")).toEqual({
    status: "unknown",
    reason: "unavailable",
  })
  await Promise.all([memory.dispose(), disk.dispose()])
})
test.each(STORAGES)("the end takes back all that storage %s gave out", async (storage) => {
  const filesystem = await createTestFilesystem({ storage })
  const root = await filesystem.root("/")
  await write(root, "file", "x")
  await root.mkdir("dir")
  const file = await root.open("file", { access: "readwrite" })
  const [duplicate, revision, stage] = await Promise.all([
    file.duplicate(),
    root.openRevision("file"),
    root.stageFile(),
  ])
  await stage.write(bytesOf("staged"))
  const pages = root.readdir("/", { pageEntries: 1 })[Symbol.asyncIterator]()
  await pages.next()
  // One that has begun is still answered.
  const late = file.duplicate()
  const end = filesystem.dispose()
  const last = await late
  await end
  const into = new Uint8Array(1)
  const over = [
    file.read(into, { offset: 0n }),
    duplicate.write(into),
    last.read(into, { offset: 0n }),
    revision.read(into, 0n),
    stage.write(into),
    pages.next(),
    root.stat("."),
    root.readdir("/")[Symbol.asyncIterator]().next(),
    filesystem.root("/"),
  ]
  expect(await Promise.all(over.map(errnoOf))).toEqual(over.map(() => Errno.EBADF))
})

test.each(STORAGES)("staged contents fill the pending file in %s", async (storage) => {
  const filesystem = await createTestFilesystem({ storage })
  try {
    const root = await filesystem.root("/", { symlinks: "reject" })
    await root.createPending("example", await optionsFor("abc"))
    const { ino, version } = await root.stat("example", { follow: false })
    const durability = storage === "disk" ? "durable" : "visible"
    await fill(root, { ino, version }, "abc", durability)
    expect(await read(root, "example")).toBe("abc")
    expect(await root.stat("example")).toMatchObject({ ino, version, mode: 0o755 })
    await root.close()
  } finally {
    await filesystem.dispose()
  }
})

test("staged contents larger than the disk cache are filled in full", async () => {
  const filesystem = await createTestFilesystem({ storage: "disk", maxBytes: 2 * 1024 * 1024 })
  try {
    const root = await filesystem.root("/")
    const text = "a".repeat(4 * 1024 * 1024) + "last"
    await root.createPending("large", await optionsFor(text))
    await fill(root, await root.stat("large"), text, "durable")
    expect(await read(root, "large", text.length)).toBe(text)
  } finally {
    await filesystem.dispose()
  }
}, 30_000)
