/** `createRuntime()` in Bun, from the sources, as a product's tests call it. */
import { afterEach, expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../../../../../index.ts"
import { testCap } from "../../../../subprocess-caps.ts"

let runtime: Runtime | undefined
afterEach(() => runtime?.dispose())

test(
  "a runtime starts without any option, has files, and ends for the next one",
  async () => {
    for (const text of ["first", "second"]) {
      runtime = createRuntime()
      const { filesystem } = runtime
      expect(await filesystem.readText("/work/file")).toBeUndefined()
      await filesystem.writeFile("/work/file", text)
      expect(await filesystem.readText("/work/file")).toBe(text)
      const { exit } = await runtime.run("/bin/nothing")
      expect(exit).toMatchObject({ kind: "start-failed", error: "ENOENT" })
      await runtime.dispose()
      await expect(filesystem.readText("/work/file")).rejects.toThrow()
    }
  },
  testCap(),
)
test(
  "a runtime can end before it has started",
  async () => {
    runtime = createRuntime()
    const ready = runtime.filesystem.ready()
    ready.catch(() => {})
    await runtime.dispose()
    await expect(ready).rejects.toThrow()
  },
  testCap(),
)
