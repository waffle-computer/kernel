/**
 * A page without time while its programs work. In WebKit the volume's file grows only when the page has time, so programs
 * have to do with the file as it is until then.
 */
import type { Tabs } from "../../kernel/runner/tabs.ts"
import { openPage, type PageCase, stopped } from "./store-page.ts"
import { Trouble } from "./trouble.ts"

/** `while-busy.c`, and where the page puts it. */
export const WHILE_BUSY = "while-busy"
const PROGRAM = "/tmp/while-busy"
/** The programs go on until it is there. */
const ENOUGH = "/tmp/enough"
const DONE = "done\n"
/** Until both programs are at work. */
const BEGIN_MS = 1000
/** So long that the disk Worker asks the browser about its file meanwhile. WebKit answers only when the page has time. */
const BUSY_MS = 4000
/** More than can be under way when the disk Worker or the program stops. */
const READS = 16

export const BUSY_CASES: readonly PageCase[] = [
  {
    name: "while the page is busy, programs go on reading, and one that saves hears of no full disk",
    async work(t: Tabs, volume: string) {
      const page = await openPage(t)
      const { call } = page
      const failed = await call("start", volume, Trouble.COUNTED)
      t.check("the volume opens", failed === null, failed)
      await call("install", WHILE_BUSY, PROGRAM)
      const made = await call("run", PROGRAM, "large")
      t.check("a file that is larger than the memory for it", made === DONE, made)
      const work = Promise.all(["reads", "saves"].map((what) => call("run", PROGRAM, what)))
      await Bun.sleep(BEGIN_MS)
      const count = await call("busy", BUSY_MS, READS)
      await call("write", ENOUGH, "")
      const [reads, saves] = await work
      t.check("no read waits for the page", count >= READS, count)
      t.check("every read goes well", reads === DONE, reads)
      t.check("every save goes well, if later", saves === DONE, saves)
      await stopped(page)
    },
  },
]
