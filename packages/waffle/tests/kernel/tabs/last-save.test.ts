/** A page that is left while a real disk Worker saves on another thread. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { chooseForFile } from "../scene.ts"
import { WORKER } from "../world.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { type LastSave, Late } from "./slow-writer-disk.ts"
import { newVolume, programsOf, writeFile } from "./two-threads.ts"

await chooseForFile(afterAll)

let worker: Worker
afterEach(() => worker.terminate())

test.each([Late.NOTHING, Late.WRITES, Late.FREES, Late.NEVER_STOPS])(
  "a page that is left saves once more what a program changes during the last save, and says so when something is lost. It %s",
  async (late) => {
    const volume = newVolume()
    worker = new Worker(new URL("slow-writer-disk.ts", import.meta.url))
    const mounted = new Promise((resolve) => worker.addEventListener("message", resolve))
    worker.postMessage({ ...volume, late } satisfies LastSave)
    await mounted
    const browser = new PlayedBrowser()
    const programs = programsOf(volume, WORKER)
    const { w, at } = programs
    browser.store = { w, at }
    const tab = await browser.lead()
    writeFile(programs, "/early")
    const isLost = late === Late.NEVER_STOPS
    expect(tab.leave()).toBe(!isLost)
    expect(isDirty(w)).toBe(late === Late.FREES || isLost)
    expect(browser.note !== "").toBe(isLost)
    // Its programs live on in all cases.
    expect(tab.story).toEqual([])
    await browser.close()
  },
)
