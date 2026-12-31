/**
 * What a person hears of a mapped file whose last bytes the disk never got: from the next page, and from a tab. The disk Worker's loop,
 * the volume and the notes are the real ones.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { FakeLocks } from "../../../../../../tools/waffle-sim/origin/locks.ts"
import { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { EMPTIED, foundIn } from "../../../../kernel/page/disk-mount.ts"
import { stopSystem } from "../../../../kernel/page/own/machine.ts"
import { LostChanges } from "../../../../kernel/page/own/lost-changes.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { Losses } from "../../../../kernel/tabs/unsaved.ts"
import { fileState, letGo, letGoOnceSaved, takeBack } from "../../../../store/disk/disk-hold.ts"
import { Flag } from "../../../../store/disk/head-values.ts"
import { hasUnsaved, type StoreWords } from "../../../../store/disk/unsaved.ts"
import { settledNsAt } from "../../../../store/time.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { mounted } from "../../../store/mounted.ts"
import { Core } from "../../core/builds.ts"
import { unlink } from "../../core/programs.ts"
import { mountedDisk } from "../../page/disk/quiet-worker.ts"
import { PlayedStorage } from "../../page/own/played-pages.ts"
import { chooseForFile } from "../../scene.ts"
import { AT_CWD } from "../../world.ts"
import { OwnerLossReason } from "../../../../vfs/runtime-error.ts"
import { PAGE } from "./fixture.ts"
import { Loop } from "./loop.ts"
import { OTHER, PATH } from "./stored.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const VOLUME = "work"
const SIZES = { inodes: 256, pages: 256 }
/** Where the program writes, what is there on the disk, and what it writes. */
const [AT, BEFORE, WRITTEN] = [8, 1, 201]
/** The volume's file is given up, and nobody has to wait for the disk. */
const NO_REFUSAL = 0

let loop: Loop
afterEach(() => loop?.end())

const wordsOf = ({ w, scene }: Loop): StoreWords => ({ w, at: scene.world.at })
const isClosed = (): Promise<void> =>
  loop.until("the file is closed", () => fileState(loop.w) === FileState.CLOSED)

/** What all pages of a site share, and the pages. */
class Site {
  readonly storage = new PlayedStorage()
  readonly told: unknown[] = []
  private readonly locks = new FakeLocks()
  private pages = 0
  /** The page whose disk Worker runs in `loop`. Its start is over, and it has saved all that it has. */
  first(): LostChanges {
    return this.page(wordsOf(loop), foundIn(loop.stored.disk))
  }
  /** The next page, on what the disk has by now. Its start is over, and it has looked for notes. */
  async next(): Promise<unknown[]> {
    const { store, disk } = mounted(new MemoryFile(loop.stored.volume.file), SIZES, EMPTIED)
    const page = this.page(store, foundIn(disk))
    page.look()
    await Bun.sleep(0)
    page.end()
    return this.told.splice(0)
  }
  private page(files: StoreWords, found: ReturnType<typeof foundIn>): LostChanges {
    const page = new LostChanges({
      files,
      found,
      volume: VOLUME,
      life: `page-${this.pages++}`,
      told: new AbortController().signal,
      onError: (error) => void this.told.push(error),
      locks: this.locks,
      storage: () => this.storage,
      hearNotes: () => {},
    })
    page.started()
    return page
  }
}

interface Held {
  readonly path?: string
}
/**
 * A program has written into a mapped file, and another Worker has its buffer. An ordinary file has a change too, so the next save takes
 * the time of the volume on.
 */
async function held({ path = PATH }: Held = {}) {
  loop = new Loop()
  const { world } = loop.scene
  expect(world.by.mkdir(world.seat.proc, AT_CWD, "/tmp", 0o777)).toBe(0)
  const { fd, mapping } = await loop.mapped(PAGE, path)
  const site = new Site()
  const page = site.first()
  loop.scene.write(mapping.part, AT, WRITTEN)
  loop.writePages(OTHER, WRITTEN, 1)
  const busy = await loop.other(mapping.part)
  expect(busy(Busy.Take)).toBe(0)
  return { fd, mapping, site, page, release: () => expect(busy(Busy.Release)).toBe(0) }
}
/** The ordinary change is on the disk. */
const isOtherSaved = (): Promise<void> =>
  loop.until("the ordinary file is saved", () => loop.stored.savedIn(OTHER)(0) === WRITTEN)

inRust("the next page tells of mapped bytes that the last save didn't get, once", async () => {
  const { site, page } = await held()
  const left = Date.now()
  page.leaveNote()
  letGo(loop.w)
  loop.start()
  await isClosed()
  page.leaveNote()
  page.end()
  // The volume has every time that the page's files have.
  const { w, at } = wordsOf(loop)
  expect(settledNsAt(w, Head.LATEST_SAVED)).toBe(settledNsAt(w, Head.LATEST))
  expect(loop.stored.saved(AT)).toBe(BEFORE)
  const words = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  expect((await mountedDisk()).failure({ w, at }, words)).toContain("with unsaved changes")
  const told = await site.next()
  expect(told).toHaveLength(1)
  expect(told[0]).toBeInstanceOf(ChangesLost)
  expect((told[0] as ChangesLost).until).toBeGreaterThanOrEqual(left)
  expect((told[0] as ChangesLost).since).toBeLessThanOrEqual((told[0] as ChangesLost).until)
  expect(site.storage.entries.size).toBe(0)
  expect(await site.next()).toEqual([])
})

inRust("a page that ends before its file is closed leaves the note too", async () => {
  const { site, page } = await held()
  letGoOnceSaved(loop.w)
  loop.start()
  await isOtherSaved()
  await loop.until("no save goes on", () => loop.w[Head.COMMITTING] === Flag.DOWN)
  expect(fileState(loop.w)).toBe(FileState.OPEN)
  page.leaveNote()
  page.end()
  expect(await site.next()).toHaveLength(1)
})

inRust("a page takes its note back when the bytes still get through before the close", async () => {
  const { site, page, release } = await held()
  letGoOnceSaved(loop.w)
  loop.start()
  await isOtherSaved()
  page.leaveNote()
  expect(site.storage.entries.size).toBe(1)
  release()
  await isClosed()
  page.leaveNote()
  page.end()
  expect(site.storage.entries.size).toBe(0)
  expect(loop.stored.saved(AT)).toBe(WRITTEN)
  expect(await site.next()).toEqual([])
})

const NOT_SAVED = "not saved"
/** A system of which only the disk is left to end. Its page is hidden, and doesn't get to look at the file again before that. */
const systemOn = (words: StoreWords) => ({
  async stop(): Promise<boolean> {
    letGo(loop.w)
    loop.start()
    await isClosed()
    return !hasUnsaved(words)
  },
  loss: undefined,
  saveFailure: NOT_SAVED,
})

inRust("the end of a page takes its note back once everything is saved", async () => {
  const { site, page, release } = await held()
  page.leaveNote()
  expect(site.storage.entries.size).toBe(1)
  release()
  expect(await stopSystem(systemOn(wordsOf(loop)), page)).toBe(true)
  expect(site.storage.entries.size).toBe(0)
  expect(loop.stored.saved(AT)).toBe(WRITTEN)
  expect(await site.next()).toEqual([])
})
inRust("the end of a page leaves its note when the last save has left something out", async () => {
  const { site, page } = await held()
  page.leaveNote()
  expect(await stopSystem(systemOn(wordsOf(loop)), page)).toBe(NOT_SAVED)
  expect(site.storage.entries.size).toBe(1)
  expect(loop.stored.saved(AT)).toBe(BEFORE)
  expect(await site.next()).toHaveLength(1)
})
inRust(
  "the end of a page that has lost its volume leaves the note to whoever told of that",
  async () => {
    const { site, page } = await held()
    page.leaveNote()
    const loss = { reason: OwnerLossReason.Superseded, message: "gone" }
    const lost = { stop: async () => false, loss, saveFailure: NOT_SAVED }
    expect(await stopSystem(lost, page)).toBe(true)
    expect(site.storage.entries.size).toBe(1)
  },
)

inRust("nobody hears of a mapped file without a name", async () => {
  const { page, site } = await held()
  expect(unlink(loop.stored.volume.h, PATH)).toBe(0)
  letGo(loop.w)
  loop.start()
  await isClosed()
  page.leaveNote()
  expect(site.storage.entries.size).toBe(0)
  const tab = tabOn(wordsOf(loop))
  expect([tab.losses.left(), tab.note()]).toEqual([true, ""])
})
inRust("the next page doesn't miss a mapped file in /tmp", async () => {
  const { page, site, mapping } = await held({ path: "/tmp/mapped" })
  letGo(loop.w)
  loop.start()
  await isClosed()
  expect(loop.scene.isDirty(mapping.part)).toBe(true)
  page.leaveNote()
  expect(site.storage.entries.size).toBe(0)
})

// ---- A tab ----

/** What it says of `words`, and what lies there for the next page in that tab. */
function tabOn(words: StoreWords) {
  const storage = new PlayedStorage()
  const losses = new Losses(storage, VOLUME)
  losses.begin(words)
  const next = (): string => new Losses(storage, VOLUME).take()
  return { losses, next, note: () => Array.from(storage.entries.values()).join("") }
}
const LOST = ". What this tab had not saved yet is lost"

inRust("a tab and the next page in it tell of mapped bytes that are only in a buffer", async () => {
  await held()
  const tab = tabOn(wordsOf(loop))
  letGo(loop.w)
  loop.start({ onUnsaved: (refusal) => tab.losses.hear(refusal) })
  await isClosed()
  await loop.until("the tab has heard it", () => tab.note() !== "")
  expect(tab.note()).toBe(LOST)
  expect(tab.losses.left()).toBe(false)
  expect(tab.next()).toBe(LOST)
  expect(tab.losses.end(false)).toBe(LOST)
})
inRust("a tab tells of nothing when the bytes still get through before the close", async () => {
  const { release } = await held()
  const tab = tabOn(wordsOf(loop))
  letGoOnceSaved(loop.w)
  loop.start({ onUnsaved: (refusal) => tab.losses.hear(refusal) })
  await isOtherSaved()
  expect(tab.losses.left()).toBe(false)
  expect(tab.note()).toBe(LOST)
  release()
  await isClosed()
  expect(tab.losses.left()).toBe(true)
  expect([tab.note(), tab.next()]).toEqual(["", ""])
})

inRust("a tab without its file hears of mapped bytes, although nobody wakes the disk", async () => {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE)
  const heard: (number | undefined)[] = []
  const sleeps: { readonly limitMs: number; readonly heard: number }[] = []
  let isAwake = false
  /** The loop's sleeps once the file is closed. In the first one a program writes, and after three the page comes back. */
  const sleep = (_: number, limitMs: number): void => {
    if (fileState(loop.w) !== FileState.CLOSED) return
    sleeps.push({ limitMs, heard: heard.length })
    if (sleeps.length === 1) return loop.scene.write(mapping.part, AT, WRITTEN)
    if (sleeps.length < 3) return
    isAwake = true
    takeBack(loop.w)
  }
  letGo(loop.w)
  loop.start({
    sleep,
    onUnsaved: (refusal) => void heard.push(refusal),
    mail: {
      isDue: () => isAwake || fileState(loop.w) !== FileState.CLOSED,
      heard: () => new Promise(() => {}),
    },
  })
  await loop.until("the page has it back", () => sleeps.length > 2)
  expect(heard[0]).toBe(NO_REFUSAL)
  expect(sleeps.map((one) => one.heard)).toEqual([0, 1, 1])
  expect(sleeps[0]!.limitMs).toBeLessThan(Infinity)
  // It has said it, and has nothing more to look for.
  expect(sleeps[2]!.limitMs).toBe(Infinity)
})
