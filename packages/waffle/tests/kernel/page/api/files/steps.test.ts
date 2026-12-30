/** Which calls others wait for. */
import { expect, test } from "bun:test"
import { Steps } from "../../../../../kernel/page/own/files/steps.ts"
import type { PageFiles } from "../../../../../kernel/page/page-files.ts"

test("only the end waits for a call that has all it wants of the files and waits for the disk", async () => {
  // Nothing here touches a file. Each call only asks whether the tables are whole.
  const steps = new Steps({ mustBeWhole: () => {} } as PageFiles)
  const disk = Promise.withResolvers<void>()
  const saving = steps.admitSaving(() => disk.promise)
  await steps.settled()
  let isOver = false
  const over = steps.end().then(() => (isOver = true))
  await Bun.sleep(1)
  expect(isOver).toBe(false)
  disk.resolve()
  await Promise.all([saving, over])
})
