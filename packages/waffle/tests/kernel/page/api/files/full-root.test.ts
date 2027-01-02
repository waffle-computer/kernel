/** The last name allowed in the root must still leave a volume that can start again. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { ROWS_FOR_A_MOVE } from "../../../world.ts"
import { chooseForFile } from "../../../scene.ts"
import { patiently } from "../../beside.ts"
import { bytesOf, endAll, start } from "../rooted/product.ts"
import { Disk, errnoOf } from "./file-runtime.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const ROWS = 256
const PAGES = 32
/** For each file there are so many rows for names. */
const NAMES = 2

test("a full root opens again with fewer rows than new names leave free", async () => {
  const file = new MemoryFile()
  // The next page has fewer rows by just what this one spares for a move.
  const first = await start({
    disk: Disk.CALM,
    file,
    pages: PAGES,
    rows: ROWS + ROWS_FOR_A_MOVE / NAMES,
  })
  const fill = async (nameOf: (number: number) => string): Promise<number> => {
    for (let count = 0; ; count++) {
      const result = await errnoOf(first.filesystem.writeFile(nameOf(count), ""))
      if (result === Errno.ENOSPC) return count
      expect(result).toEqual({ answer: undefined })
    }
  }
  const long = await fill((number) => `/${`${number}`.padEnd(100, "-")}`)
  await fill((number) => `/${number}`)
  await first.filesystem.sync()
  await endAll()
  const { filesystem, beside } = await start({ disk: Disk.CALM, file, pages: PAGES, rows: ROWS })
  expect(await filesystem.readText(`/${"0".padEnd(100, "-")}`)).toBe("")
  expect(long).toBeGreaterThan(ROWS)
  const program = beside.programIn(beside.newProcess().slot)
  for (const path of ["/dev", "/dev/null"]) {
    const fd = await patiently(() => program.open(path))
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(program.close(fd)).toBe(0)
  }
  // It is as full as it can be.
  expect(await errnoOf(filesystem.writeFile("/x", ""))).toBe(Errno.ENOSPC)
  await filesystem.remove(`/${"0".padEnd(100, "-")}`)
  await filesystem.writeFile("/x", "")
  expect(await filesystem.readText("/x")).toBe("")
  await filesystem.sync()
  await endAll()
  // The image needs a new /bin even though another ordinary name did not fit.
  const next = await start({
    disk: Disk.CALM,
    file,
    pages: PAGES,
    rows: ROWS,
    tool: bytesOf("new"),
  })
  expect(await next.filesystem.readText("/bin/tool")).toBe("new")
})
