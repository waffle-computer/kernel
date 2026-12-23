import { expect, test } from "bun:test"
import { Head } from "../src/shared/layout.ts"
import { LockTaken, SharedLock } from "../src/shared/lock.ts"

// Whoever makes a long change in steps lets others have the lock in between, but only when it knows that somebody waits.
test("a page that waits for the lock tells the holder", async () => {
  const words = new Int32Array(new SharedArrayBuffer(Head.LOADS * Int32Array.BYTES_PER_ELEMENT))
  const holder = new Worker(new URL("./lock-holder.ts", import.meta.url).href)
  const said = (): Promise<unknown> => new Promise((resolve) => holder.addEventListener("message", ({ data }) => resolve(data), { once: true }))
  try {
    const held = said()
    holder.postMessage(words)
    expect(await held).toBe("held")
    const isNoted = said()
    const page = new SharedLock(words, 1)
    page.mayPark = false
    expect(() => page.take()).toThrow(LockTaken)
    await page.whenTaken(() => page.drop())
    expect(await isNoted).toBe(true)
  } finally {
    holder.terminate()
  }
})
