/** The names that a watch says, for files whose names are no text. The first one is the control. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { endAll, start } from "../rooted/product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const NAMES = [
  { what: "control: letters of UTF-8", name: "caf\u00e9" },
  { what: "a byte that is no UTF-8", name: "caf\udce9" },
  { what: "a mark at the start", name: "\ufeffbom" },
]
for (const { what, name } of NAMES)
  test(`a watch says the name that the page has for a file: ${what}`, async () => {
    const { filesystem } = await start()
    await filesystem.mkdirp("/work")
    const heard = new Set<string | null>()
    const watch = filesystem.watch("/work", {
      onBatch: ({ events }) => {
        for (const event of events) heard.add(event.name)
      },
    })
    while (heard.size === 0) {
      await filesystem.writeFile("/work/probe", "")
      await filesystem.sync()
    }
    heard.clear()
    await filesystem.writeFile(`/work/${name}`, "text")
    await filesystem.sync()
    expect(await filesystem.listFiles("/work")).toContain(`/work/${name}`)
    expect(Array.from(heard)).toEqual([name])
    // What an app does with it.
    expect(await filesystem.readText(`/work/${Array.from(heard)[0]}`)).toBe("text")
    watch.close?.()
  })
