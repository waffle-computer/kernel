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

// The package hands out its source, so somebody else's bundler builds it, and a Worker may have a global `Bun`.
test("nobody checks the lock in a build that doesn't ask for it", () => {
  const lock = new URL("../src/shared/lock.ts", import.meta.url).href
  const program = `import { SharedLock } from "${lock}"; new SharedLock(new Int32Array(new SharedArrayBuffer(4096)), 1).drop(); console.log("Bun" in globalThis)`
  const { BUN_OPTIONS: _, ...env } = process.env
  const { stdout } = Bun.spawnSync([process.execPath, "--config=/dev/null", "-e", program], { env })
  expect(stdout.toString()).toBe("true\n")
})
