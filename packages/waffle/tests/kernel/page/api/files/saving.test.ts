/** A `sync` of the page whose disk never answers. */
import { afterAll, expect, test } from "bun:test"
import { Saving } from "../../../../../kernel/page/own/files/saving.ts"
import { Steps } from "../../../../../kernel/page/own/files/steps.ts"
import { isInRust } from "../../../core/files.ts"
import { chooseForFile } from "../../../scene.ts"
import { BROKEN, noteBroken } from "../../broken-note.ts"
import { machineOf } from "../life/machine.ts"

await chooseForFile(afterAll)

/** The page would have noticed something by then. */
const QUIET_MS = 30
/** Much longer than it takes to look again. */
const HANG_MS = 5000
const waits = (ms: number): Promise<string> => Bun.sleep(ms).then(() => "it waits")

test.skipIf(!isInRust())(
  "a sync that waits for the disk says so when a table is found broken",
  async () => {
    const { files, kernel } = machineOf()
    const saving = new Saving(files, new Steps(files)).sync().catch(String)
    expect(await Promise.race([saving, waits(QUIET_MS)])).toBe("it waits")
    noteBroken(kernel)
    expect(await Promise.race([saving, waits(HANG_MS)])).toBe(`Error: ${BROKEN}`)
  },
)

test.skipIf(!isInRust())("sync of files in memory reports the broken table", async () => {
  const { files, kernel } = machineOf()
  expect(files.isDurable).toBe(false)
  const saving = new Saving(files, new Steps(files))
  noteBroken(kernel)
  expect(await saving.all().catch(String)).toBe(`Error: ${BROKEN}`)
})
