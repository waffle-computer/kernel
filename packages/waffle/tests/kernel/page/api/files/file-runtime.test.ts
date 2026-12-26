/** What the tests of files leave behind for those that run after them in the same process. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Disk, fileRuntime } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

/** So long a disk that goes on would have many turns. */
const LONG_MS = 50

test.each(Object.values(Disk))("a played disk ends with its runtime (%s)", async (disk) => {
  const { runtime, filesystem } = await fileRuntime({ disk })
  await filesystem.writeFile("/tmp/file", "text")
  await runtime.dispose()
  const timers = spyOn(globalThis, "setTimeout")
  try {
    const end = performance.now() + LONG_MS
    // Without a timer that counts.
    while (performance.now() < end) await new Promise(setImmediate)
    expect(timers.mock.calls.length).toBe(0)
  } finally {
    timers.mockRestore()
  }
})
