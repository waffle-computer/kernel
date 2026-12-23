/** A page that is left while a real disk Worker saves on another thread. */
import { afterEach, expect, test } from "bun:test"
import { isSaved } from "../../../kernel/core.ts"
import { layoutOf } from "../core.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { type LastSave, Owner, SIZES, writeFile } from "./slow-writer-disk.ts"

let worker: Worker
afterEach(() => worker.terminate())

test.each([true, false])(
  "a page that is left says whether a program has changed something during the last save: %p",
  async (writesLate) => {
    const memory = new SharedArrayBuffer(layoutOf(SIZES).bytes)
    worker = new Worker(new URL("slow-writer-disk.ts", import.meta.url))
    const mounted = new Promise((resolve) => worker.addEventListener("message", resolve))
    worker.postMessage({ memory, writesLate } satisfies LastSave)
    await mounted
    const browser = new PlayedBrowser()
    browser.store = new Int32Array(memory)
    const tab = await browser.lead()
    writeFile(memory, Owner.PAGE, "/early")
    expect(tab.leave()).toBe(!writesLate)
    expect(isSaved(browser.store)).toBe(!writesLate)
    expect(browser.note !== "").toBe(writesLate)
    // Its programs live on in both cases.
    expect(tab.story).toEqual([])
    await browser.close()
  },
)
