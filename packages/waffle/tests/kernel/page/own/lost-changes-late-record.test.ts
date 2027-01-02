/**
 * A page opens its volume while the device doesn't give the newest root record. It is left before anything of it is saved, and its last
 * save is the first. That one finds the record, doesn't go over it, and the mount ends. The app of a page that is left hears nothing of
 * that any more.
 */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { fileState, letGo } from "../../../../store/disk/disk-hold.ts"
import { R, readRoots } from "../../../../store/disk/root.ts"
import { HesitatingFile } from "../../../store/hesitating-file.ts"
import { FileState } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { isInVolume, NAME, type Page, setFileTime, Site } from "./played-pages.ts"

await chooseForFile(afterAll)

const NOON = Date.UTC(2026, 11, 25, 12)
const [SAVED_AT, CHANGED_AT, CLOSED_AT] = [NOON + 1000, NOON + 5000, NOON + 9000]
afterEach(() => void setSystemTime())

/** A site whose volume has something, and a page that opened it by the older record. */
async function openedInDoubt(): Promise<{ site: Site; file: HesitatingFile; page: Page }> {
  setFileTime(SAVED_AT)
  const [site, file] = [new Site(), new HesitatingFile()]
  const before = await site.open({ file })
  before.create("/mine")
  before.save()
  await before.close()
  file.place = readRoots(file)[0]![R.GENERATION]! & 1
  const page = await site.begin({ file })
  expect(file.looks).toBeGreaterThan(0)
  page.changes.started()
  return { site, file, page }
}

test("the next page tells what was lost with a page that was left during its first save, when a newer record came back in it", async () => {
  const { site, file, page } = await openedInDoubt()
  setSystemTime(CHANGED_AT)
  page.fill("/last")
  setSystemTime(CLOSED_AT)
  file.givenAt = 1
  const work = page.work(file, function* ({ w }) {
    // As a page that is left: its last save begins, and the note comes with it.
    letGo(w)
    page.changes.leaveNote()
    while (fileState(w) !== FileState.CLOSED) yield 1
  })
  expect(await work.catch((error) => error)).toMatchObject({ state: FileState.CHANGED })
  await page.close()

  expect([isInVolume(file, "/mine"), isInVolume(file, "/last")]).toEqual([true, false])
  const next = await site.open({ file })
  await Bun.sleep(0)
  expect(next.told).toEqual([new ChangesLost(NAME, SAVED_AT, CLOSED_AT)])
  expect(site.storage.entries.size).toBe(0)
})
