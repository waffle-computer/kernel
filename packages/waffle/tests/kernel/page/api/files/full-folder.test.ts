/** One folder whose names fill the table. They are all in memory or none, so the disk can make no room for one more. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { chooseForFile } from "../../../scene.ts"
import { optionsFor } from "../late-files/reader.ts"
import { endAll, start } from "../rooted/product.ts"
import { Disk, errnoOf } from "./file-runtime.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const ROWS = 256
/** Such a name takes three rows. */
const nameOf = (what: string): string => `/work/${what.padEnd(100, "-")}`

test.each([Disk.NONE, Disk.CALM])(
  "a file in a full folder gets another name, disk: %s",
  async (disk) => {
    const { filesystem } = await start({ disk, rows: ROWS })
    const make = (path: string): Promise<unknown> => errnoOf(filesystem.writeFile(path, ""))
    const fill = async (pathOf: (number: number) => string): Promise<number> => {
      let count = 0
      while ((await make(pathOf(count))) !== Errno.ENOSPC) count++
      return count
    }
    const long = await fill((number) => nameOf(`${number}`))
    await fill((number) => `/work/${number}`)
    expect(long).toBeGreaterThan(ROWS / 2)
    expect(await make("/work/one-more")).toBe(Errno.ENOSPC)
    const root = await filesystem.root("/work")
    expect(await errnoOf(root.createPending("one-more", await optionsFor("text")))).toBe(
      Errno.ENOSPC,
    )
    await filesystem.move(nameOf("0"), nameOf("moved"))
    await filesystem.move(nameOf("moved"), nameOf("again"))
    expect(await filesystem.readText(nameOf("again"))).toBe("")
    expect(await make("/work/one-more")).toBe(Errno.ENOSPC)
  },
)
