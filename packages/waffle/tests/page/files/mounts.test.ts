/**
 * Several file systems in one tree, as `docs/vfs.md` says. The new kernel's page has no calls for them yet, so each test
 * is marked as failing, and the run says so once one passes.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { codeOf, type Page, start, stopAll } from "./start.ts"
import { chooseForFile } from "../../kernel/scene.ts"

await chooseForFile(afterAll)

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const KIB = 1024
/** A name with a byte that is no text, and one with what a decoder would put there. */
const RAW = "/mnt/a\uDCFF"
const RAW_BYTES = Uint8Array.of(...encoder.encode("/mnt/a"), 0xff)
const LOOK_ALIKE = "/mnt/a\uFFFD"

afterEach(stopAll)

async function textIn(page: Page, folder: string, name: string): Promise<string> {
  const root = await page.filesystem.root(folder)
  try {
    return decoder.decode((await root.readFile(name)).bytes)
  } finally {
    await root.close()
  }
}

test.failing("a second place for a folder can be for reading only", async () => {
  const page = start()
  await page.filesystem.mkdirp("/src")
  await page.filesystem.writeFile("/src/file", "bound")
  await page.filesystem.mkdirp("/ro")
  const source = await page.filesystem.root("/src")
  await page.mounts.bind(source, "/ro", { readOnly: true })
  expect(await textIn(page, "/ro", "file")).toBe("bound")
  const second = await page.filesystem.root("/ro")
  expect(await codeOf(second.open("new", { access: "write", create: true }))).toBe("EROFS")
  expect(await codeOf(second.open("file", { access: "write" }))).toBe("EROFS")
  expect(await codeOf(second.unlink("file"))).toBe("EROFS")
  // One file system, but two mounts.
  expect(await codeOf(source.linkFrom(second, "file", "alias"))).toBe("EXDEV")
  await page.filesystem.writeFile("/src/file", "changed")
  expect(await textIn(page, "/ro", "file")).toBe("changed")
  await second.close()
  await source.close()
})
test.failing(
  "a mount in use stays, and goes when nobody uses it or when it is let go",
  async () => {
    const page = start()
    await page.filesystem.mkdirp("/src")
    await page.filesystem.writeFile("/src/file", "bound")
    for (const at of ["/one", "/two"]) await page.filesystem.mkdirp(at)
    const source = await page.filesystem.root("/src")
    const one = await page.mounts.bind(source, "/one", { readOnly: false })
    const two = await page.mounts.bind(source, "/two", { readOnly: false })
    const inOne = await page.filesystem.root("/one")
    const inTwo = await page.filesystem.root("/two")
    const file = await inTwo.open("file", { access: "read" })
    expect(await codeOf(page.mounts.unmount(one.id))).toBe("EBUSY")
    await inOne.close()
    expect(await codeOf(page.mounts.unmount(one.id))).toBe("ok")
    expect(await codeOf(page.mounts.unmount(two.id, { detach: true }))).toBe("ok")
    // Who has a file open goes on with it.
    expect((await file.stat()).size).toBe(5n)
    expect(await page.filesystem.readText("/one/file")).toBeUndefined()
    expect(await page.filesystem.readText("/two/file")).toBeUndefined()
    await file.close()
    await inTwo.close()
    await source.close()
  },
)
test("a path doesn't leave its mount", async () => {
  const page = start()
  const root = await page.filesystem.root("/")
  expect(await codeOf(root.stat("run/file"))).toBe("EXDEV")
  await root.close()
})
test("mounts are made at the start, at paths that are bytes too", async () => {
  const paths = [RAW, "/mnt/café", LOOK_ALIKE]
  const page = start({
    mounts: [
      { at: "/", type: "tmpfs", rootMode: 0o755 },
      { at: RAW_BYTES, type: "tmpfs", createMountPoint: true },
      { at: encoder.encode("/mnt/café"), type: "tmpfs", createMountPoint: true },
      { at: LOOK_ALIKE, type: "tmpfs", createMountPoint: true },
    ],
  })
  for (const [at, path] of paths.entries()) await page.filesystem.writeFile(`${path}/mark`, `${at}`)
  for (const [at, path] of paths.entries())
    expect(await page.filesystem.readText(`${path}/mark`)).toBe(`${at}`)
  const places = page.mounts.list().map(({ at }) => Array.from(at))
  expect(places).toEqual(
    [encoder.encode("/"), RAW_BYTES]
      .concat([encoder.encode("/mnt/café"), encoder.encode(LOOK_ALIKE)])
      .map((bytes) => Array.from(bytes)),
  )
})
/** What all files in memory may take together. The other limits are for the disk, and far away. */
const LIMIT = 1024 * KIB
const FAR = 1 << 30
const BUDGET = {
  cleanBytes: FAR,
  dirtyBytes: FAR,
  metadataBytes: FAR,
  scratchBytes: FAR,
  transportBytes: FAR,
  controlBytes: FAR,
  tmpfsBytes: LIMIT,
}
test.failing(
  "full memory refuses what is too much, and has room again when a file is gone",
  async () => {
    const { filesystem } = start({ filesystemBudget: BUDGET })
    await filesystem.writeFile("/file", "kept")
    const root = await filesystem.root("/")
    const file = await root.open("file", { access: "write" })
    expect(await codeOf(file.write(new Uint8Array(2 * LIMIT), { offset: 4n }))).toBe("ENOSPC")
    expect((await file.stat()).size).toBe(4n)
    expect(await filesystem.readText("/file")).toBe("kept")
    // `/dev/shm` is another file system with the same limit.
    const most = new Uint8Array(0.6 * LIMIT)
    expect(await codeOf(filesystem.writeFile("/dev/shm/most", most))).toBe("ok")
    expect(await codeOf(filesystem.writeFile("/more", most))).toBe("ENOSPC")
    await filesystem.remove("/dev/shm/most")
    expect(await codeOf(filesystem.writeFile("/more", most))).toBe("ok")
    await file.close()
    await root.close()
  },
)
