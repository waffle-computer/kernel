import { OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { PAGE, PAGE_WORDS, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import type { SharedStore } from "../../../kernel/core.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { Recorder } from "../../../store/recorder.ts"
import { History } from "../history.ts"
import { difference, pictureOf } from "../picture.ts"
import { FixedCheck } from "./checks.ts"
import type { Mounted } from "./mounted.ts"
import { firstLoose, lastStep, rowsOf, tabOn } from "./recorded.ts"
import { fails } from "./referee.ts"

/** What fills each page of a file, beside the page's own number. */
type Pages = readonly number[]
/** A page with different bytes. No file is filled with that. */
const MIXED = 0
const LINES_MOST = 6
const nameOf = (path: string): string => path.slice(1)

/** The name of a file, and how many pages in a row are filled with the same number. */
function lineOf(name: string, pages: Pages): string {
  let line = name
  for (let from = 0, to = 0; from < pages.length; from = to) {
    while (to < pages.length && pages[to] === pages[from]) to++
    line += ` ${to - from}×${pages[from]}`
  }
  return line
}
/** What a program writes from page `first` on. The first word of each page is its number, so that no other page looks like it. */
function filled(value: number, first: number, pages: number): Uint8Array {
  const words = new Int32Array(pages * PAGE_WORDS).fill(Math.imul(value, 0x0101_0101))
  for (let i = 0; i < pages; i++) words[i * PAGE_WORDS] = first + i
  return new Uint8Array(words.buffer)
}
function fillOf(page: Int32Array, number: number): number {
  const four = page[1] ?? MIXED
  if (page[0] !== number) return MIXED
  for (const word of page.subarray(1)) if (word !== four) return MIXED
  const value = four & 0xff
  return Math.imul(value, 0x0101_0101) === four ? value : MIXED
}
/** The same line from the store, or with the error that a program gets. */
function lineIn(store: SharedStore, name: string): string {
  const h = store.open(ROOT_INO, `/${name}`, OpenFlag.READ, 0)
  if (h < 0) return `${name} errno ${-h}`
  const size = store.size(h)
  const bytes = new Uint8Array(size)
  let [done, count] = [0, 0]
  while ((count = store.read(h, bytes.subarray(done), done)) > 0) done += count
  store.close(h)
  if (count < 0) return `${name} errno ${-count}`
  if (done !== size || size % PAGE !== 0) return `${name} ${done} of ${size} bytes`
  const pages = Array.from({ length: size / PAGE }, (_, page) =>
    fillOf(new Int32Array(bytes.buffer, page * PAGE, PAGE_WORDS), page),
  )
  return lineOf(name, pages)
}
/** Every file that a program finds. */
function pictureIn(store: SharedStore): string {
  const names: string[] = []
  const h = store.open(ROOT_INO, "/", OpenFlag.READ, 0)
  store.readdir(h, 0, (name) => {
    if (name !== "." && name !== "..") names.push(name)
    return true
  })
  store.close(h)
  return pictureOf(names.map((name) => lineIn(store, name)))
}

/**
 * What programs have been told: their files, from their own calls and the answers alone, and which of that was called saved.
 * After a power cut the volume must show one of the saved states, all of it, and none from before what the disk had for certain.
 */
export class Told {
  private readonly past: History<undefined>

  /** With files that nothing can take back any more. */
  constructor(private readonly files = new Map<string, Pages>()) {
    this.past = new History(this.picture, undefined)
  }
  /** The same files, as if all of them had been saved long ago. */
  settled(): Told {
    return new Told(new Map(this.files))
  }
  get picture(): string {
    return pictureOf(Array.from(this.files, ([path, pages]) => lineOf(nameOf(path), pages)))
  }

  /** Fill pages of a file with `value`. False when the store did not take all of them. */
  put(store: SharedStore, path: string, value: number, pages: number, first = 0): boolean {
    const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    if (h < 0) return false
    const wrote = store.write(h, filled(value, first, pages), first * PAGE)
    store.close(h)
    const taken = Math.max(0, wrote) / PAGE
    const before = this.files.get(path) ?? []
    const now = before.slice(0, first).concat(Array<number>(taken).fill(value))
    this.files.set(path, now.concat(before.slice(first + taken)))
    return taken === pages
  }
  /** That always works, also on a full volume. */
  remove(store: SharedStore, path: string): void {
    const errno = store.unlink(ROOT_INO, path)
    if (errno !== 0) throw new Error(`${path} is not deleted: ${errno}`)
    this.files.delete(path)
  }
  rename(store: SharedStore, from: string, to: string): void {
    const errno = store.rename(ROOT_INO, from, ROOT_INO, to)
    if (errno !== 0) throw new Error(`${from} is not renamed: ${errno}`)
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
  }

  /** When so many flushes had returned, a program heard that `picture` is saved. */
  saved(flushes: number, picture = this.picture): void {
    this.past.add(picture, undefined)
    this.past.confirm(this.past.latest, { flush: flushes, group: 0 })
  }
  /** What a mount shows of all this. `flushes`: so many of the first ones brought everything. */
  judge(store: SharedStore, flushes: number, when: string): void {
    const picture = pictureIn(store)
    const least = this.past.savedBy(flushes)
    const { version } = this.past.judge(picture)
    if (version >= least) return
    const cause = version < 0 ? "a mount shows what never was saved" : "what was saved is gone"
    const lines = difference(this.past.pictureAt(least), picture).split("\n").slice(0, LINES_MOST)
    fails(FixedCheck.SAVED, cause, `${when}\n${lines.join("\n")}`)
  }
  /** What is different now from what programs have been told, or nothing. */
  missingIn(store: SharedStore): string {
    return difference(this.picture, pictureIn(store))
  }
}

export function opened(file: MemoryFile, sizes: StoreSizes, when: string): Mounted {
  try {
    return tabOn(file, sizes)
  } catch (error) {
    return fails(FixedCheck.SAVED, "a volume does not open", `${when}: ${String(error)}`)
  }
}
interface Cuts {
  /** The first one is after so many flushes. Without that there is only the one at the end. */
  readonly from?: number
  /** Something else that every mount has to show. */
  look?(tab: Mounted, when: string): void
}
/** The writes since the flush that made all before them certain, on a disk that has those. */
function looseWrites(file: Recorder, sure: number, end: number): Recorder {
  const loose = new Recorder(file.after((step) => step < sure))
  loose.steps.splice(0, 1, ...file.steps.slice(sure, end + 1))
  return loose
}
/** Cut the power after each flush, with every choice of the last ones missing, and look at what a mount shows. */
export function cutPower(file: Recorder, sizes: StoreSizes, told: Told, cuts: Cuts = {}): void {
  const { from = lastStep(file), look } = cuts
  for (let end = from; end <= lastStep(file); end++) {
    const sure = firstLoose(end)
    const loose = looseWrites(file, sure, end)
    for (const row of rowsOf([true, false], loose.steps.length)) {
      // Without the writes since the last flush it is a cut of the round before.
      if (end > from && row.at(-1) === false) continue
      // The same disk as with these writes, because there are none.
      if (row.some((isThere, i) => !isThere && loose.steps[i]!.length === 0)) continue
      const when = `after flush ${end}, of the last ones came: ${row.join(", ")}`
      const tab = opened(
        loose.after((step) => row[step] === true),
        sizes,
        when,
      )
      const whole = row.concat(false).indexOf(false)
      told.judge(tab.store, sure + whole, when)
      look?.(tab, when)
    }
  }
}
