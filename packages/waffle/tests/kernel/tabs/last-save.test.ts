/** A page that is left while a real disk Worker saves on another thread. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { isDirty } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { WORKER } from "../world.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { type LastSave, Late, newVolume, programsOf, writeFile } from "./slow-writer-disk.ts"

await chooseForFile(afterAll)

let worker: Worker
afterEach(() => worker.terminate())

test.each([Late.NOTHING, Late.WRITES, Late.FREES])(
  "a page that is left says whether a program has changed something during the last save. It %s, and only a write is lost",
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
    const isLost = late === Late.WRITES
    expect(tab.leave()).toBe(!isLost)
    expect(isDirty(w)).toBe(late !== Late.NOTHING)
    expect(browser.note !== "").toBe(isLost)
    // Its programs live on in all cases.
    expect(tab.story).toEqual([])
    await browser.close()
  },
)
