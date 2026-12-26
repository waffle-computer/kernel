/** What was in `/tmp` before a start is deleted while programs already use the new one, and wherever the tab ends. */
import type { Tabs } from "../../kernel/runner/tabs.ts"
import {
  isKept,
  openPage,
  type PageCase,
  stopped,
  type StorePage,
  withVolume,
} from "./store-page.ts"
import { Trouble } from "./trouble.ts"

/** `uses-tmp.c`, and where the page puts it. */
export const USES_TMP = "uses-tmp"
const PROGRAM = "/work/uses-tmp"
/** The program makes some of the same names. */
const [FOLDERS, FILES] = [150, 100]
const MADE = "10 folders, 500 files, 500 right\n"

/** A start whose disk Worker takes long for every read, so that the old files are there for a while. */
async function slowStart(t: Tabs, { call }: StorePage, volume: string): Promise<void> {
  await call("start", volume, undefined, true)
  await call("install", USES_TMP, PROGRAM)
  await call("fill", "/tmp", FOLDERS, FILES)
  await call("stop")
  const failed = await call("start", volume, Trouble.SLOW)
  t.check("the volume opens", failed === null, failed)
  const told = await call("run", PROGRAM, "make")
  t.check("a program finds no old name", told === "0 names before\n", told)
  const seen = await call("run", PROGRAM, "look")
  t.check("and has its own files", seen === MADE, seen)
}
/** The old files are gone from the disk after some more commits. */
async function expectRoom(t: Tabs, { call }: StorePage): Promise<void> {
  const used = await call("usedBelow", FOLDERS * FILES)
  t.check("the room of the old files is free", used < FOLDERS * FILES, used)
}
/**
 * A volume whose old `/tmp` is most of it, and a file that has no room beside that. A volume keeps 16 MiB for the pages in memory, and
 * the last save of a page makes its file no longer. So the old files alone must have room for both.
 */
const MIB = 1 << 20
const [OLD_BYTES, NEW_BYTES] = [32 * MIB, 12 * MIB]

export const EMPTYING_CASES: readonly PageCase[] = [
  {
    name: "a program uses /tmp while the old files are deleted, and loses none of its own",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await slowStart(t, page, volume)
      const [before, after] = await call("readsLater")
      t.check("the old files are still being deleted by then", after! > before!, [before, after])
      await call("go")
      await expectRoom(t, page)
      const seen = await call("run", PROGRAM, "look")
      t.check("the program's files are there in the end", seen === MADE, seen)
      await stopped(page)
      const again = await call("start", volume)
      t.check("the volume opens again", again === null, again)
      const names = await call("names", "/tmp")
      t.check("the next start has an empty /tmp too", names.length === 0, names)
      t.check("and every other file", await isKept(page), "lost")
      await stopped(page)
    },
  },
  {
    name: "a tab ends while the old files are deleted, and the next one goes on",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      await slowStart(t, page, volume)
      const [before, after] = await page.call("readsLater")
      t.check("the old files are still being deleted by then", after! > before!, [before, after])
      const next = await openPage(t)
      await page.close()
      const failed = await next.call("start", volume)
      t.check("the volume opens", failed === null, failed)
      const names = await next.call("names", "/tmp")
      t.check("/tmp is empty", names.length === 0, names)
      await expectRoom(t, next)
      t.check("every other file is there", await isKept(next), "lost")
      await stopped(next)
    },
  },
  {
    name: "a volume on a full device opens, and what was in /tmp makes room",
    async work(t, volume) {
      const page = await withVolume(t, volume)
      const { call } = page
      await call("start", volume)
      await call("write", "/tmp/old", "o".repeat(OLD_BYTES))
      await stopped(page)
      const failed = await call("start", volume, Trouble.NO_GROWTH)
      t.check("the volume opens", failed === null, failed)
      const old = await call("read", "/tmp/old")
      t.check("/tmp is empty", old === null, old?.length)
      const text = "n".repeat(NEW_BYTES)
      await call("write", "/work/new", text)
      await stopped(page)
      const again = await call("start", volume)
      t.check("the volume opens again", again === null, again)
      const saved = await call("read", "/work/new")
      t.check("all is saved", saved === text, saved?.length)
      t.check("the other file too", await isKept(page), "lost")
      await stopped(page)
    },
  },
]
