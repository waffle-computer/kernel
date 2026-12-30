import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { Head, PAGE, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { APART } from "../../../../store/disk/flushes.ts"
import { R, readRoot } from "../../../../store/disk/root.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { isContents, Recorder, type Write } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { fails } from "./referee.ts"
import { Gap } from "./left-out-input.ts"
import { mounted, type Mounted, type SearchStore } from "./mounted.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
const MODE = 0o644
/** After so many saves all that came before them is on the disk for sure. */
const SETTLED = 2 * APART + 1

/** One tab whose syncs are answered. */
export function tabOn(file: DiskFile, sizes: StoreSizes = SIZES): Mounted {
  const tab = mounted(file, sizes)
  tab.store.onSync = () => {
    const { w } = tab.store
    const wanted = Atomics.load(w, Head.SYNC_WANT)
    const result = tab.disk.commit()
    // The synchronous disk must answer before the program can collect the receipt.
    if (Atomics.load(w, Head.SYNC_DONE) - wanted < 0)
      fails(FixedCheck.SOON, "a commit returned without answering its sync")
    return result
  }
  return tab
}
/** As the disk Worker's loop makes them while nobody needs it. */
export function flushAhead({ disk }: Mounted, most = Infinity): void {
  for (let left = most; left > 0 && disk.isUnsettled; left--) disk.flushAhead()
}
export const storeOn = (file: DiskFile): SearchStore => tabOn(file).store

export function write(store: SearchStore, path: string, value: number): void {
  const h = store.open(path, OpenFlag.CREAT | OpenFlag.WRITE, MODE)
  if (!(h > 0)) throw new Error(`cannot open ${path}: ${h}`)
  const count = store.write(h, new Uint8Array(PAGE).fill(value), 0)
  const closed = store.close(h)
  if (count !== PAGE || closed !== 0)
    throw new Error(`${path} wrote ${count} bytes and closed with ${closed}`)
}
export function save(store: SearchStore, path: string, value: number): void {
  write(store, path, value)
  const errno = store.sync()
  if (errno !== 0) throw new Error(`${path} is not saved: ${errno}`)
}
/** No file is filled with that. */
const MIXED = 0
/** What fills a file of one page, or the error. */
export function look(store: SearchStore, path: string): number {
  const h = store.open(path, OpenFlag.READ, 0)
  if (h < 0) return h
  const page = new Uint8Array(PAGE)
  const count = store.read(h, page, 0)
  const isWhole = count === PAGE && page.every((byte) => byte === page[0])
  const isAll = isWhole && store.read(h, new Uint8Array(PAGE), PAGE) === 0
  store.close(h)
  if (count < 0) return count
  return isAll ? page[0]! : MIXED
}

/** The writes since the last flush, or before the `step`th one. */
export const lastStep = ({ steps }: Recorder): number => steps.length - 1
/** The first flush that can be missing after so many. */
export const firstLoose = (flushes: number): number => Math.max(0, flushes - APART)

/** Every row of so many answers. */
export function rowsOf<T>(answers: readonly T[], length: number): readonly (readonly T[])[] {
  if (length === 0) return [[]]
  return rowsOf(answers, length - 1).flatMap((row) => answers.map((one) => row.concat(one)))
}

/**
 * `/old` is 1 and was saved long ago. `/new` has been saved again and again since. That was by the second owner of the volume:
 * only from then on have both root records been there for long, and the next owner waits no longer than any other.
 */
export function settled(): { readonly file: Recorder; readonly store: SearchStore } {
  const file = new Recorder()
  save(storeOn(file), "/old", 1)
  const store = storeOn(file)
  for (let i = 0; i < SETTLED; i++) save(store, "/new", 10 + i)
  return { file, store }
}

/** The same writes and flushes again. After the last of `steps` no flush has returned. */
export function replayed(whole: Recorder, steps: readonly (readonly Write[])[]): Recorder {
  const file = new Recorder(whole.start)
  file.truncate(whole.getSize())
  for (const [i, writes] of steps.entries()) {
    if (i > 0) file.flush()
    for (const write of writes) file.write(write.bytes, write)
  }
  return file
}
/** What a tab leaves that is gone after none of its writes, after the first one, and so on. */
export function endings(whole: Recorder): Recorder[] {
  const all = whole.steps.flatMap((writes, step) => writes.map((write) => ({ step, write })))
  return Array.from({ length: all.length + 1 }, (_, count) => {
    const left = all.slice(0, count)
    const steps = Array.from({ length: (left.at(-1)?.step ?? 0) + 1 }, (_, step) =>
      left.filter((one) => one.step === step).map(({ write }) => write),
    )
    return replayed(whole, steps)
  })
}

export function afterGap(gap: Gap): MemoryFile {
  const { file, store } = settled()
  const from = lastStep(file)
  save(store, "/new", 20)
  if (gap === Gap.COMMIT) {
    save(store, "/new", 21)
    save(store, "/new", 22)
    return file.after((step) => step !== from)
  }
  // The next owner's first record says that it was saved.
  if (storeOn(file).sync() !== 0) throw new Error("not saved")
  return file.after((step, write) => step < from || !isContents(write))
}
/**
 * The mount after that begins a new tree and saves `/old` as 2. At the second power cut only that tree's node is missing. So
 * the next mount goes back to the older tree.
 */
export function withoutTree(gap: Gap): { readonly file: MemoryFile; readonly tree: number } {
  const file = new Recorder(afterGap(gap))
  save(storeOn(file), "/old", 2)
  const tree = readRoot(file)![R.TREE]! * PAGE
  if (tree === 0) throw new Error("the first mount begins no new tree")
  const from = firstLoose(lastStep(file))
  return { file: file.after((step, write) => step < from || write.at !== tree), tree }
}
