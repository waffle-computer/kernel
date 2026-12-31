/**
 * What a person hears of a mapped file whose last bytes the disk never got: from the next page, and from a tab. The disk Worker's loop,
 * the volume and the notes are the real ones.
 */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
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
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { System } from "../../../../kernel/page/system.ts"
import { memoryFor } from "../../page/api/memory.ts"
import { BROKEN, noteBroken } from "../../page/broken-note.ts"
import { pageTables } from "../../page/page-store.ts"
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
/** What there is of a page once another one has read its note. */
const NOTE_AND_MARK = 2
/** Some turns, in which a page that has its lock tells of a loss. */
const TOLD_MS = 20
/** Long enough for a small save, also on a busy computer. */
const SAVE_LIMIT_MS = 3000

let loop: Loop
afterEach(() => loop?.end())

const wordsOf = ({ w, scene }: Loop): StoreWords => ({ w, at: scene.world.at })
const isClosed = (): Promise<void> =>
  loop.until("the file is closed", () => fileState(loop.w) === FileState.CLOSED)

const lifeOf = (page: number): string => `page-${page}`
const FIRST = lifeOf(0)
/** What all pages of a site share, and the pages. */
class Site {
  readonly storage = new PlayedStorage()
  readonly told: unknown[] = []
  private readonly locks = new FakeLocks()
  private pages = 0
  private readonly life = Promise.withResolvers<void>()
  constructor() {
    void this.locks.request(lifeLock(FIRST), {}, () => this.life.promise)
  }
  /** The first page's disk Worker is ended, and its lock is free. */
  endDisk(): void {
    this.life.resolve()
  }
  readonly diskEnded = this.life.promise
  /** The page whose disk Worker runs in `loop`. Its start is over, and it has saved all that it has. */
  first(): LostChanges {
    return this.page(wordsOf(loop), foundIn(loop.stored.disk))
  }
  /** The next page, on what the disk has by now. Its start is over, and it has looked for notes. */
  reads(): LostChanges {
    const { store, disk } = mounted(new MemoryFile(loop.stored.volume.file), SIZES, EMPTIED)
    const page = this.page(store, foundIn(disk))
    page.look()
    return page
  }
  /** What that one tells once the first page is gone. */
  async next(): Promise<unknown[]> {
    this.endDisk()
    const page = this.reads()
    await Bun.sleep(0)
    page.end()
    return this.told.splice(0)
  }
  private page(files: StoreWords, found: ReturnType<typeof foundIn>): LostChanges {
    const page = new LostChanges({
      files,
      found,
      volume: VOLUME,
      life: lifeOf(this.pages++),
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

// ---- The end of a page, beside one that has read its note ----

const LATE = new Error("the end goes wrong after the last save")
/** What the disk Worker says and does at the end. */
interface LastTurn {
  /** Called once the last save is over, before the page looks at the tables for the last time. */
  readonly afterClose?: (system: System) => void
  /** The page has heard that it is gone. */
  readonly isGone?: boolean
  readonly fails?: boolean
}
/** A system of which only the disk is left to end, in the tables of `loop`. What comes after the end of its disk Worker waits for `goOn`. */
async function ending(site: Site, { afterClose, isGone, fails }: LastTurn = {}) {
  const { memory, at } = loop.scene.kernel
  const { page: kernel, files } = pageTables(at, { memory, core: memoryFor(at).core })
  const own = await mountedDisk()
  const { promise: rest, resolve: goOn } = Promise.withResolvers<void>()
  const { close } = own
  const system = Object.assign(Object.create(System.prototype) as object, {
    kernel,
    files,
    own: Object.assign(own, {
      async close(...given: Parameters<typeof close>) {
        if (!isGone) loop.start()
        const isSaved = await close.apply(own, given)
        afterClose?.(system)
        return isSaved
      },
      async end() {
        site.endDisk()
        await rest
        if (fails) throw LATE
      },
    }),
    options: { volume: VOLUME, saveLimitMs: SAVE_LIMIT_MS },
    diskGone: isGone ? Promise.resolve() : undefined,
    undertaker: new Undertaker(kernel),
    remotes: new Map(),
    pending: { stop() {} },
    ended: new AbortController(),
    keeperEnd: new AbortController(),
    watchEnd: new AbortController(),
    pageLock: { release() {} },
  }) as unknown as System
  return { system, goOn }
}
/** The page is hidden and has noted its bytes, and another one has read that. Then the page ends, and `isHeld`: a Worker keeps the file. */
async function endsBeside(isHeld: boolean, turn?: LastTurn) {
  const { site, page, release } = await held()
  page.leaveNote()
  const reader = site.reads()
  expect(site.storage.entries.size).toBe(NOTE_AND_MARK)
  if (!isHeld) release()
  const { system, goOn } = await ending(site, turn)
  const stopped = stopSystem(system, page).catch(String)
  await site.diskEnded
  // The other page has got the lock, and this one has not gone on since.
  await Bun.sleep(TOLD_MS)
  const told = site.told.splice(0)
  const left = site.storage.entries.size
  goOn()
  const said = await stopped
  reader.end()
  if (isHeld) release()
  return { told, left, said }
}

inRust(
  "a page that waits for the end of another one hears of no loss when that saves everything",
  async () => {
    expect(await endsBeside(false)).toEqual({ told: [], left: 0, said: true })
    expect(loop.stored.saved(AT)).toBe(WRITTEN)
  },
)
inRust("it hears of the loss when the last save has left something out", async () => {
  const { told, left, said } = await endsBeside(true)
  expect(told).toEqual([expect.any(ChangesLost)])
  expect([left, said]).toEqual([0, "The volume closed with unsaved changes."])
  expect(loop.stored.saved(AT)).toBe(BEFORE)
})
inRust("it hears of it when the disk Worker is gone before it has saved", async () => {
  const { told, said } = await endsBeside(false, { isGone: true })
  expect(told).toEqual([expect.any(ChangesLost)])
  expect(said).toBe("The disk Worker ended before it confirmed the save.")
  expect(loop.stored.saved(AT)).toBe(BEFORE)
})
inRust("it hears of it when the last look after the save finds a broken table", async () => {
  const afterClose = ({ kernel }: System): void => noteBroken(kernel)
  const { told, said } = await endsBeside(false, { afterClose })
  expect(told).toEqual([expect.any(ChangesLost)])
  expect(said).toBe(`Error: ${BROKEN}`)
})
inRust("it hears of it when the page loses its volume during the save", async () => {
  const loss = { reason: OwnerLossReason.Superseded, message: "gone" }
  const { told, said } = await endsBeside(false, { afterClose: (system) => (system.loss = loss) })
  expect(told).toEqual([expect.any(ChangesLost)])
  // The page itself has told its app.
  expect(said).toBe(true)
})
inRust(
  "what goes wrong after the last save is told by the page itself, and nothing is lost",
  async () => {
    expect(await endsBeside(false, { fails: true })).toEqual({
      told: [],
      left: 0,
      said: String(LATE),
    })
    expect(loop.stored.saved(AT)).toBe(WRITTEN)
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
/** Longer than a disk Worker in line for its file waits between a few looks. */
const SOME_LOOKS_MS = 200
/** While its file is away nobody saves anything, so what a tab has said of mapped bytes stays true at whatever moment it looks. */
inRust(
  "a tab in line for its file says that mapped bytes are unsaved until it has the file",
  async () => {
    loop = new Loop()
    const { mapping } = await loop.mapped(PAGE)
    const tab = tabOn(wordsOf(loop))
    const lock = Promise.withResolvers<void>()
    const heard: (number | undefined)[] = []
    letGo(loop.w)
    loop.start({
      takeLock: () => lock.promise,
      onUnsaved: (refusal) => {
        heard.push(refusal)
        tab.losses.hear(refusal)
      },
    })
    await isClosed()
    takeBack(loop.w)
    await loop.until("it is in line", () => fileState(loop.w) === FileState.RETURNING)
    expect([tab.losses.left(), tab.note()]).toEqual([true, ""])
    loop.scene.write(mapping.part, AT, WRITTEN)
    await loop.until("the tab has heard it", () => tab.note() !== "")
    loop.scene.write(mapping.part, AT + 1, WRITTEN)
    await Bun.sleep(SOME_LOOKS_MS)
    expect([heard, tab.losses.left(), tab.note()]).toEqual([[NO_REFUSAL], false, LOST])
    lock.resolve()
    await loop.until("the bytes are saved", () => loop.stored.saved(AT) === WRITTEN)
    await loop.until("the tab has heard that too", () => heard.length > 1)
    expect(heard).toEqual([NO_REFUSAL, undefined])
    expect([tab.losses.left(), tab.note()]).toEqual([true, ""])
  },
)
inRust(
  "the mapped file goes while the tab is hidden, and what it had is still unsaved",
  async () => {
    loop = new Loop()
    const { mapping } = await loop.mapped(PAGE)
    const tab = tabOn(wordsOf(loop))
    letGo(loop.w)
    loop.start()
    await isClosed()
    loop.scene.write(mapping.part, AT, WRITTEN)
    expect(tab.losses.left()).toBe(false)
    expect(unlink(loop.stored.volume.h, PATH)).toBe(0)
    expect([tab.losses.left(), tab.note()]).toEqual([false, LOST])
  },
)

/** A look reads where the list of changed files begins, and once more at its end, so that it hears of what has come into the list. */
const When = {
  BEFORE_THE_LIST: "before the first time",
  AFTER_THE_LIST: "after the second time",
} as const
/** `happens` once during a look, beside one of these two times. */
function lookWhile(when: (typeof When)[keyof typeof When], happens: () => void): boolean {
  const words = wordsOf(loop)
  const load = Atomics.load.bind(Atomics)
  let times = 0
  const loadThen = (from: Int32Array, index: number): number => {
    if (from.buffer !== words.w.buffer || index !== Head.DIRTY_INODES) return load(from, index)
    times++
    if (times === 1 && when === When.BEFORE_THE_LIST) happens()
    const seen = load(from, index)
    if (times === 2 && when === When.AFTER_THE_LIST) happens()
    return seen
  }
  const spy = spyOn(Atomics, "load").mockImplementation(loadThen as typeof Atomics.load)
  try {
    return hasUnsaved(words)
  } finally {
    spy.mockRestore()
  }
}
inRust(
  "a look finds what is unsaved, although a save takes the rest in the middle of it",
  async () => {
    loop = new Loop()
    const { mapping } = await loop.mapped(PAGE)
    loop.writePages(OTHER, WRITTEN, 1)
    const isFound = lookWhile(When.BEFORE_THE_LIST, () => {
      loop.scene.write(mapping.part, AT, WRITTEN)
      expect(loop.stored.disk.commit()).toBe(0)
    })
    expect(isFound).toBe(true)
  },
)
inRust(
  "a look finds mapped bytes, although they come into the file in the middle of it",
  async () => {
    loop = new Loop()
    const { mapping } = await loop.mapped(PAGE)
    loop.scene.write(mapping.part, AT, WRITTEN)
    const isFound = lookWhile(When.AFTER_THE_LIST, () => {
      expect(loop.stored.sweep.saveNow(loop.stored.want)?.errno).toBe(0)
    })
    expect(isFound).toBe(true)
  },
)
