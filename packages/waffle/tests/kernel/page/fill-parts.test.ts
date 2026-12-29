/** Copying a program out of the image can need many more disk requests than a single step allows. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { chooseForFile } from "../scene.ts"
import { Core } from "../core/builds.ts"
import { Disk } from "./api/files/file-runtime.ts"
import { endAll, start } from "./api/rooted/product.ts"

const core = await chooseForFile(afterAll)
afterEach(endAll)

const rustOnly = test.skipIf(core === Core.TYPESCRIPT)
const MIB = 1024 * 1024
const CACHE_PAGES = 256

async function image(size: number) {
  const tool = new Uint8Array(size).fill(65)
  tool[size - 1] = 67
  const { files, filesystem } = await start({ disk: Disk.CALM, pages: CACHE_PAGES, tool })
  const root = await filesystem.root("/bin")
  const file = await root.open("tool", { access: "readwrite" })
  return { root, file, filesystem, rust: files.inRust! }
}

rustOnly("a one-byte overwrite can bring a 32 MiB program through a 1 MiB cache", async () => {
  const size = 32 * MIB + 1
  const { file, root } = await image(size)
  try {
    expect(await file.write(Uint8Array.of(66), { offset: 0n })).toBe(1)
    const pair = new Uint8Array(2)
    expect(await file.read(pair, { offset: 0n })).toBe(2)
    expect(pair).toEqual(Uint8Array.of(66, 65))
    expect(await file.read(pair, { offset: BigInt(size - 2) })).toBe(2)
    expect(pair).toEqual(Uint8Array.of(65, 67))
  } finally {
    await file.close()
    await root.close()
  }
})

rustOnly("another page read can finish between two parts of an image fill", async () => {
  const { file, root, filesystem, rust } = await image(4 * MIB)
  await filesystem.writeFile("/work/other", "other")
  const fill = rust.fill.bind(rust)
  const started = Promise.withResolvers<void>()
  let parts = 0
  const trace = spyOn(rust, "fill").mockImplementation((part, data) => {
    const next = fill(part, data)
    if (next !== undefined && next > 0) {
      parts++
      started.resolve()
    }
    return next
  })
  try {
    const writing = file.write(Uint8Array.of(66), { offset: 0n })
    await Promise.race([started.promise, writing])
    expect(await filesystem.readText("/work/other")).toBe("other")
    const before = parts
    expect(await writing).toBe(1)
    expect(before).toBeGreaterThan(0)
    expect(before).toBeLessThan(parts)
  } finally {
    trace.mockRestore()
    await file.close()
    await root.close()
  }
})
