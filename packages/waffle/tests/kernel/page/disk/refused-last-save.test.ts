/** What a page or a tab says of its last save when it ends after it gave its file up. No sync has waited for that save. */
import { afterAll, expect, test } from "bun:test"
import { fileState, letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import type { StoreWords } from "../../../../store/disk/unsaved.ts"
import { Losses } from "../../../../kernel/tabs/unsaved.ts"
import { LoopFile, liveDay, SIZES, synced } from "../../../store/disk-day.ts"
import { mounted } from "../../../store/mounted.ts"
import { put, valueOf } from "../../../store/one-value.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { Errno as StoreErrno } from "../../../../kernel/tables/files.ts"
import { chooseForFile } from "../../scene.ts"
import { mountedDisk } from "./quiet-worker.ts"

await chooseForFile(afterAll)

const VALUE = 2
/** In the disk Worker's own time, which costs nothing. */
const MOST_MS = 10_000

class RefusingFile extends LoopFile {
  refuses: (() => Error) | undefined
  /** Whether what it took by then is there after a power cut, nobody knows. */
  failsToFlush = false
  override write(from: Uint8Array, options: { at: number }): number {
    if (this.refuses) throw this.refuses()
    return super.write(from, options)
  }
  override truncate(size: number): void {
    if (this.refuses) throw this.refuses()
    super.truncate(size)
  }
  override flush(): void {
    if (this.failsToFlush) throw broken()
    super.flush()
  }
}
interface LastSave {
  readonly hasSavedBefore: boolean
  readonly refuses?: () => Error
}
/** The words that the page shares with its disk Worker once the file is closed, and whether a new page finds the last file. */
async function lastSave({ hasSavedBefore, refuses }: LastSave) {
  const file = new RefusingFile()
  let words: StoreWords | undefined
  await liveDay(file, function* (day) {
    const { store, w } = day
    if (hasSavedBefore) {
      put(store, "/before", 1)
      expect(yield* synced(day)).toBe(0)
    }
    put(store, "/last", VALUE)
    file.refuses = refuses
    letGo(w)
    for (let ms = 0; ms < MOST_MS && fileState(w) !== FileState.CLOSED; ms++) yield 1
    // When the day is over, the disk Worker puts an error of its own there.
    words = { w: new Int32Array(new SharedArrayBuffer(w.byteLength)), at: store.at }
    words.w.set(w)
  })
  expect(fileState(words!.w)).toBe(FileState.CLOSED)
  return { words: words!, isThere: valueOf(mounted(file, SIZES).store, "/last") === VALUE }
}
function noted() {
  const notes = new Map<string, string>()
  const losses = new Losses(
    {
      getItem: (key) => notes.get(key) ?? null,
      setItem: (key, value) => void notes.set(key, value),
      removeItem: (key) => void notes.delete(key),
    },
    "work",
  )
  return { losses, note: () => Array.from(notes.values()).join("") }
}

const full = (): Error => new DOMException("no more room", "QuotaExceededError")
const broken = (): Error => new Error("the device failed")
const ENDS = [
  { how: "is full", refuses: full, note: "because the disk was full" },
  { how: "fails", refuses: broken, note: "because the disk did not take them" },
] as const

for (const hasSavedBefore of [false, true]) {
  const when = hasSavedBefore ? "a later save" : "the first save"
  test.each(ENDS)(
    `a disk that $how during ${when} has not saved everything, and the page and the tab say so`,
    async ({ refuses, note }) => {
      const { words, isThere } = await lastSave({ hasSavedBefore, refuses })
      expect(isThere).toBe(false)
      expect(await (await mountedDisk()).close(words, 1)).toBe(false)
      const tab = noted()
      tab.losses.begin(words)
      expect(tab.losses.left()).toBe(false)
      expect(tab.note()).toContain(note)
      expect(tab.losses.endCleared()).toContain(note)
    },
  )
  test(`everything is saved when the disk takes ${when} as the last one`, async () => {
    const { words, isThere } = await lastSave({ hasSavedBefore })
    expect(isThere).toBe(true)
    expect(await (await mountedDisk()).close(words, 1)).toBe(true)
    const tab = noted()
    tab.losses.begin(words)
    expect(tab.losses.left()).toBe(true)
    expect(tab.note()).toBe("")
  })
}

test("a full disk that has taken every save is not to blame for what nobody has saved yet", () => {
  const { store } = mounted(new LoopFile(), SIZES)
  put(store, "/saved", 1)
  expect(store.sync()).toBe(0)
  // It has room for nothing more, so nothing can be added. It has refused no save.
  Atomics.store(store.w, Head.FULL, StoreErrno.NOSPC)
  const tab = noted()
  tab.losses.begin(store)
  expect(tab.losses.left()).toBe(true)
  expect(store.unlink("/saved")).toBe(0)
  expect(tab.losses.left()).toBe(false)
  expect(tab.note()).toBe(". What this tab had not saved yet is lost")
})

interface Superseded {
  readonly refuses?: () => Error
  readonly failsToFlush?: boolean
  readonly writesLater?: boolean
}
/** The same words once another page has changed the volume, and this one's disk Worker has asked for it in vain. */
async function superseded({
  refuses,
  failsToFlush = false,
  writesLater,
}: Superseded): Promise<StoreWords> {
  const file = new RefusingFile()
  let words: StoreWords | undefined
  const day = liveDay(file, function* ({ store, w }) {
    words = store
    put(store, "/last", VALUE)
    Object.assign(file, { refuses, failsToFlush })
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield 1
    Object.assign(file, { refuses: undefined, failsToFlush: false })
    const { store: other } = mounted(file, SIZES)
    expect(valueOf(other, "/last") === VALUE).toBe(refuses === undefined)
    put(other, "/theirs", 1)
    expect(other.sync()).toBe(0)
    if (writesLater) put(store, "/later", 1)
    takeBack(w)
    for (let ms = 0; ms < MOST_MS; ms++) yield 1
  })
  await expect(day).rejects.toThrow("somebody else has written")
  return words!
}
test.each([
  { what: "everything is saved when somebody else has changed the volume", isSaved: true },
  { what: "what the disk refused before that is not saved", refuses: broken, isSaved: false },
  { what: "nor is what it could not flush", failsToFlush: true, isSaved: false },
  { what: "nor is what was changed while the volume was away", writesLater: true, isSaved: false },
])("$what", async ({ isSaved, ...how }) => {
  const words = await superseded(how)
  expect(fileState(words.w)).toBe(FileState.CHANGED)
  expect(await (await mountedDisk()).close(words, 1)).toBe(isSaved)
})
