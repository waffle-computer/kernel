/** What a page can do with the Rust core and no program Worker. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { Files } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { Disk, errnoOf } from "./api/files/file-runtime.ts"
import { fill, optionsFor } from "./api/late-files/reader.ts"
import { bytesOf, endAll, start } from "./api/rooted/product.ts"
import { Errno } from "../../../vfs/errno.ts"

await chooseForFile(afterAll)
afterEach(endAll)

test("a page reads an image at its position and skips the source lookup on a cache hit", async () => {
  const { files, filesystem } = await start({ tool: bytesOf("first second") })
  const root = await filesystem.root("/bin")
  const file = await root.open("tool", { access: "readwrite" })
  const into = new Uint8Array(5)
  const patient = spyOn(Files.prototype, "patient")
  const source = spyOn(Files.prototype, "sourceOf")
  const position = spyOn(Files.prototype, "position")
  try {
    expect(await file.read(into)).toBe(into.length)
    expect(into).toEqual(bytesOf("first"))
    expect(await file.read(into, { offset: 6n })).toBe(into.length)
    expect(into).toEqual(bytesOf("secon"))
    expect(await file.seek(0n, "current")).toBe(5n)
    await file.write(bytesOf("last "), { offset: 0n })
    if (files.inRust) {
      expect(patient.mock.contexts).not.toContain(files)
      expect(source.mock.contexts).not.toContain(files)
      expect(position.mock.contexts).not.toContain(files)
    }
  } finally {
    patient.mockRestore()
    source.mockRestore()
    position.mockRestore()
  }
  const stat = files.inRust && spyOn(files.inRust, "statOpen")
  try {
    const all = new Uint8Array(12)
    expect(await file.read(all, { offset: 0n })).toBe(all.length)
    expect(all).toEqual(bytesOf("last  second"))
    if (stat) expect(stat).not.toHaveBeenCalled()
  } finally {
    stat?.mockRestore()
    await file.close()
    await root.close()
  }
})

test("a page without programs checks the pending source and finishes a fill larger than one step", async () => {
  const { filesystem } = await start({ disk: Disk.CALM, pages: 2048 })
  const root = await filesystem.root("/work")
  const text = "x".repeat(4 * 1024 * 1024) + "end"
  await root.createPending("large", await optionsFor(text))
  const file = await root.stat("large")
  expect(await errnoOf(fill(root, file, "other"))).toBe(Errno.EIO)
  expect(await root.stat("large")).toEqual(file)
  await fill(root, file, text)
  expect(await filesystem.readText("/work/large")).toBe(text)
  await root.close()
})
