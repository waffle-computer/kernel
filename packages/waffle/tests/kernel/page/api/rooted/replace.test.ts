/** A product replaces files and links of its system in one step each, and asks later what has become of it. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { Disk, errnoOf, fileRuntime, type FileRuntime } from "../files/file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const visible = (operation: string) => ({ operation, durability: "visible" }) as const
const durable = (operation: string) => ({ operation, durability: "durable" }) as const

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})
async function start(disk: Disk = Disk.CALM): Promise<RootedFilesystem> {
  made = await fileRuntime({ disk })
  await made.filesystem.ready()
  await made.filesystem.mkdirp("/system")
  return made.filesystem.root("/system")
}
async function read(root: RootedFilesystem, path: string): Promise<string> {
  return new TextDecoder().decode((await root.readFile(path)).bytes)
}

test("a file has the mode that was said, with every bit of it", async () => {
  const root = await start()
  for (const mode of [0o666, 0o6777]) {
    await root.replaceFile("tool", new Uint8Array(1), { ...visible(`${mode}`), mode })
    expect(await root.stat("tool")).toMatchObject({ mode })
  }
})
test("a product installs a new version of its system in one step", async () => {
  const root = await start()
  const stage = await root.stageFile({ mode: 0o755 })
  await stage.write(bytesOf("version "))
  await stage.write(bytesOf("one"))
  await stage.finish()
  const first = await root.replaceFile("tool", stage, durable("install 1"))
  expect(first.durability).toBe("durable")
  expect(first.receipt).toMatchObject({ kind: "durable", effect: "published", volume: "0" })
  expect(await read(root, "tool")).toBe("version one")
  expect((await root.stat("tool")).version).toEqual(first.version)
  expect((await root.stat("tool")).mode).toBe(0o755)

  const next = await root.replaceFile("tool", bytesOf("version two"), {
    ...visible("install 2"),
    ifVersion: first.version,
  })
  expect(await read(root, "tool")).toBe("version two")
  expect((await root.stat("tool")).version).toEqual(next.version)
  const late = { ...visible("install 3"), ifVersion: first.version }
  expect(await errnoOf(root.replaceFile("tool", bytesOf("x"), late))).toBe(Errno.ESTALE)
  expect(await read(root, "tool")).toBe("version two")

  await root.replaceSymlink("current", "tool", visible("point 1"))
  expect(await read(root, "current")).toBe("version two")
  expect(await root.reconcile("install 1")).toMatchObject({
    status: "committed",
    receipt: { operation: "install 1", version: first.version },
  })
  expect(await root.reconcile("install 3")).toEqual({ status: "not-committed" })
})
