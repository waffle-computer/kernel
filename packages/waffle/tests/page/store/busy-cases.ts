/**
 * A page without time while its programs work. In WebKit the volume's file grows only when the page has time, so programs
 * have to do with the file as it is until then.
 */
import type { Tabs } from "../../kernel/runner/tabs.ts"
import { openPage, type PageCase, stopped } from "./store-page.ts"

/** `while-busy.c`, and where the page puts it. */
export const WHILE_BUSY = "while-busy"
const PROGRAM = "/tmp/while-busy"
const BUSY_MS = 4000
/** Less than the page is busy, and more than a machine with much to do takes for one read. */
const PAUSE_MS = 3000
/** Until both programs are at work. */
const BEGIN_MS = 1000

export const BUSY_CASES: readonly PageCase[] = [
  {
    name: "while the page is busy, programs go on reading, and one that saves hears of no full disk",
    async work(t: Tabs, volume: string) {
      const page = await openPage(t)
      const { call } = page
      const failed = await call("start", volume)
      t.check("the volume opens", failed === null, failed)
      await call("install", WHILE_BUSY, PROGRAM)
      const made = await call("run", PROGRAM, "large")
      t.check("a file that is larger than the memory for it", made === "done\n", made)
      const ms = String(BEGIN_MS + BUSY_MS + BEGIN_MS)
      const work = Promise.all(["reads", "saves"].map((what) => call("run", PROGRAM, what, ms)))
      await Bun.sleep(BEGIN_MS)
      await call("busy", BUSY_MS)
      const [reads, saves] = await work
      t.check("no read waits for the page", Number(reads) < PAUSE_MS, reads)
      t.check("every save goes well, if later", Number(saves) >= 0, saves)
      await stopped(page)
    },
  },
]
