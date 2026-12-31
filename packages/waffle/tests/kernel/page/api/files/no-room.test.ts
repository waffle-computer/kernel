/** `writeFile` with no room for the new contents: what the file has afterwards. The first test is the control. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { optionsFor } from "../late-files/reader.ts"
import { bytesOf, endAll, start } from "../rooted/product.ts"
import { chooseForFile } from "../../../scene.ts"
import { errnoOf } from "./file-runtime.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const MIB = 1024 * 1024
const TOOL = "the program ".repeat(1000)
const much = new Uint8Array(4 * MIB)

test("control: an ordinary file keeps what it has", async () => {
  const { filesystem } = await start({ pages: 512 })
  await filesystem.writeFile("/work/file", TOOL)
  expect(await errnoOf(filesystem.writeFile("/work/file", much))).toBe(Errno.ENOSPC)
  expect((await filesystem.readText("/work/file"))?.length).toBe(TOOL.length)
})

test("a program of the system keeps what it has", async () => {
  const { filesystem } = await start({ pages: 512, tool: bytesOf(TOOL) })
  expect((await filesystem.readText("/bin/tool"))?.length).toBe(TOOL.length)
  expect(await errnoOf(filesystem.writeFile("/bin/tool", much))).toBe(Errno.ENOSPC)
  expect((await filesystem.readText("/bin/tool"))?.length).toBe(TOOL.length)
})

test("a file that awaits its contents still awaits them", async () => {
  const { filesystem } = await start({ pages: 512 })
  await filesystem.mkdirp("/work")
  const root = await filesystem.root("/work")
  await root.createPending("late", await optionsFor(TOOL))
  expect((await root.stat("late")).pending).toBe(true)
  expect(await errnoOf(filesystem.writeFile("/work/late", much))).toBe(Errno.ENOSPC)
  const { pending, size } = await root.stat("late")
  expect({ pending, size }).toEqual({ pending: true, size: BigInt(TOOL.length) })
})
