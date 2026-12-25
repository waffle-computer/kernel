/** A page that is left while a real disk Worker saves on another thread. */
import { afterEach, expect, test } from "bun:test"
import { isDirty } from "../../../kernel/core.ts"
import { layoutOf } from "../core.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { type LastSave, Late, Owner, SIZES, writeFile } from "./slow-writer-disk.ts"

let worker: Worker
afterEach(() => worker.terminate())

test.each([Late.NOTHING, Late.WRITES, Late.FREES])(
  "a page that is left says whether a program has changed something during the last save. It %s, and only a write is lost",
  async (late) => {
    const memory = new SharedArrayBuffer(layoutOf(SIZES).bytes)
    worker = new Worker(new URL("slow-writer-disk.ts", import.meta.url))
    const mounted = new Promise((resolve) => worker.addEventListener("message", resolve))
    worker.postMessage({ memory, late } satisfies LastSave)
    await mounted
    const browser = new PlayedBrowser()
    const w = new Int32Array(memory)
    browser.store = { w, at: layoutOf(SIZES) }
    const tab = await browser.lead()
    writeFile(memory, Owner.PAGE, "/early")
    const isLost = late === Late.WRITES
    expect(tab.leave()).toBe(!isLost)
    expect(isDirty(w)).toBe(late !== Late.NOTHING)
    expect(browser.note !== "").toBe(isLost)
    // Its programs live on in all cases.
    expect(tab.story).toEqual([])
    await browser.close()
  },
)
