/** Replacing a file with an operation that is asked for again: while the disk is at work, when it fails, and what a watch hears. */
import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test"
import {
  Durability,
  type Publication,
  type RootedFilesystem,
} from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { Disk, errnoOf, fileRuntime } from "../../kernel/page/api/files/file-runtime.ts"
import {
  bytesOf,
  durable,
  endAll,
  names,
  read,
  stageOf,
  start,
  visible,
  write,
} from "../../kernel/page/api/rooted/product.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Heard } from "./heard.ts"

afterEach(endAll)

const BODY = "the same bytes"
const operation = "once"

type Ask = (root: RootedFilesystem, durability: Durability) => Promise<Publication>
const ASKS: Readonly<Record<string, Ask>> = {
  bytes: (root, durability) => root.replaceFile("a", bytesOf(BODY), { operation, durability }),
  "a stage": async (root, durability) =>
    root.replaceFile("a", await stageOf(root, BODY), { operation, durability }),
  "a link": (root, durability) => root.replaceSymlink("a", "b", { operation, durability }),
}

/** Tells when the disk is in the middle of a save, or fails there. */
class Moments extends MemoryFile {
  duringSave: (() => void) | undefined
  isBroken = false
  override flush(): void {
    const { duringSave } = this
    this.duringSave = undefined
    duringSave?.()
    if (this.isBroken) throw new Error("the device doesn't answer")
    super.flush()
  }
}

for (const [what, ask] of Object.entries(ASKS))
  test(`${what}, asked for again as durable while the first is being saved, is saved when that answers`, async () => {
    const file = new Moments()
    const { filesystem } = await start({ disk: Disk.CALM, file })
    const root = await filesystem.root("/")
    const first = await ask(root, Durability.VISIBLE)
    const { promise, resolve } = Promise.withResolvers<Publication>()
    file.duringSave = () => resolve(ask(root, Durability.DURABLE))
    const saving = root.sync()
    const second = await promise
    const left = new MemoryFile(file.crashed(() => false))
    await saving
    expect(second.version).toEqual(first.version)
    expect(second.durability).toBe(Durability.DURABLE)
    await endAll()
    const next = await start({ disk: Disk.CALM, file: left })
    const outcome = await (await next.filesystem.root("/")).reconcile(operation)
    expect(outcome).toMatchObject({ status: "committed", receipt: { version: first.version } })
  })

test("a request whose save failed is never called saved, and the next page knows nothing of it", async () => {
  const file = new Moments()
  const { runtime, filesystem } = await fileRuntime({ disk: Disk.CALM, file })
  onTestFinished(() => runtime.dispose())
  const root = await filesystem.root("/")
  await root.replaceFile("b", bytesOf("saved"), durable("earlier"))
  const ask = (durability: Durability) =>
    root.replaceFile("a", bytesOf(BODY), { operation, durability })
  const { version } = await ask(Durability.VISIBLE)
  const said = spyOn(console, "error").mockImplementation(() => {})
  onTestFinished(() => said.mockRestore())
  file.isBroken = true
  expect(await errnoOf(root.sync())).toBe(Errno.EIO)
  expect(said).toHaveBeenCalled()
  // Working again changes nothing: nobody knows what the disk has.
  file.isBroken = false
  expect(await errnoOf(ask(Durability.DURABLE))).toBe(Errno.EIO)
  expect(await errnoOf(root.reconcile(operation))).toBe(Errno.EIO)
  // The files are still there in memory, and that is all that such a request asks for.
  expect(await ask(Durability.VISIBLE)).toMatchObject({ durability: Durability.VISIBLE, version })
  expect(await errnoOf(filesystem.writeFile("/c", "late"))).toBe(Errno.EIO)
  expect(await errnoOf(root.sync())).toBe(Errno.EIO)
  const left = new MemoryFile(file.crashed(() => false))
  await runtime.dispose()

  const next = await start({ disk: Disk.CALM, file: left })
  const again = await next.filesystem.root("/")
  expect(await errnoOf(again.stat("a"))).toBe(Errno.ENOENT)
  expect(await read(again, "b")).toBe("saved")
  expect(await again.reconcile(operation)).toEqual({ status: "not-committed" })
  await again.replaceFile("a", bytesOf("other bytes"), durable(operation))
  expect(await read(again, "a")).toBe("other bytes")
})

test.each([
  ["another name", "b"],
  ["the same name", "a"],
])("while a stage is asked for, a second request with it for %s is refused", async (_, second) => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  const stage = await stageOf(root, BODY)
  const [won, refused] = await Promise.allSettled([
    root.replaceFile("a", stage, visible("first")),
    root.replaceFile(second, stage, visible("second")),
  ])
  expect(won.status).toBe("fulfilled")
  expect(refused).toMatchObject({ status: "rejected", reason: { errno: Errno.EINVAL } })
  expect(await names(root, ".")).toEqual(["a"])
  expect(await read(root, "a")).toBe(BODY)
})
test("a repeat changes nothing, so a watch hears only of the first request", async () => {
  const { filesystem } = await start({ disk: Disk.CALM })
  await filesystem.mkdirp("/work/in")
  const root = await filesystem.root("/work/in")
  const heard = await Heard.on(filesystem, "/work/in")
  const ask = (durability: Durability) =>
    root.replaceFile("a", bytesOf(BODY), { operation, durability })
  await ask(Durability.VISIBLE)
  expect(new Set(await heard.untilMark())).toEqual(new Set(["rename a"]))
  await ask(Durability.VISIBLE)
  await ask(Durability.DURABLE)
  await root.replaceFile("a", await stageOf(root, BODY), visible(operation))
  expect(await heard.untilMark()).toEqual([])
  await heard.close()
})

test("a link is replaced only when it is still the one that was read", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await root.symlink("one", "link")
  const { version } = await root.stat("link", { follow: false })
  const options = { ...visible("first"), ifVersion: version }
  const next = await root.replaceSymlink("link", "two", options)
  expect(next.version.entry).not.toBe(version.entry)
  const late = { ...visible("second"), ifVersion: version }
  expect(await errnoOf(root.replaceSymlink("link", "three", late))).toBe(Errno.ESTALE)
  expect(new TextDecoder().decode(await root.readlink("link"))).toBe("two")
})

test("an open that would empty a file fails when its folder gets another name just before", async () => {
  const { filesystem } = await start()
  const top = await filesystem.root("/")
  await top.mkdir("/work/old")
  await write(top, "/work/old/file", "precious")
  const folder = await filesystem.root("/work/old", { binding: "entry" })
  const [moved, opened] = await Promise.allSettled([
    top.rename("/work/old", "/work/new"),
    folder.open("file", { access: "write", truncate: true }),
  ])
  expect(moved.status).toBe("fulfilled")
  expect(opened).toMatchObject({ status: "rejected", reason: { errno: Errno.ESTALE } })
  expect(await names(top, "/work/new")).toEqual(["file"])
  expect(await read(top, "/work/new/file")).toBe("precious")
})
