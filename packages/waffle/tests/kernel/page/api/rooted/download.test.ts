/** The code behind `filesystem.root()` comes with the first call that needs it. */
import { afterAll, expect, mock, test } from "bun:test"
import type { Started } from "../../../../../kernel/page/api/page.ts"
import { Ownership } from "../../../../../kernel/page/api/life/ownership.ts"
import { rootedOf } from "../../../../../kernel/page/api/rooted.ts"
import type { Rooted } from "../../../../../kernel/page/api/rooted/start.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"
import { Supplies } from "../../../../../kernel/page/own/supplies.ts"
import { failOnce, offline } from "../later-page.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

test("code that couldn't be loaded once is asked for again", async () => {
  const refused = new Error("no such volume")
  const rooted: Rooted = {
    root: () => Promise.reject(refused),
    reconcile: () => Promise.reject(refused),
    end: () => Promise.resolve(),
  }
  const download = mock(() => Promise.resolve({ startRooted: () => rooted }))
  failOnce(download)
  // Only `startRooted` looks at it.
  const afterFileCalls = async (): Promise<Started> => ({}) as Started
  const { root, reconcile } = rootedOf(
    {
      afterFileCalls,
      ending: new Ending(),
      supplies: new Supplies(),
      life: { ownership: new Ownership() },
    },
    download,
  )
  await expect(root("/")).rejects.toMatchObject({ name: "RuntimeFileError", cause: offline })
  await expect(root("/")).rejects.toBe(refused)
  await expect(reconcile("0", "1")).rejects.toBe(refused)
  expect(download).toHaveBeenCalledTimes(3)
})
