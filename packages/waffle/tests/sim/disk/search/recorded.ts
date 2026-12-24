import {
  OpenFlag,
  PAGE,
  ROOT_INO,
  type SharedStore,
  StoreErrno as Errno,
  type StoreSizes,
} from "../../../kernel/core.ts"
import { APART, R, readRoot } from "../../../../store/disk/root.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { isContents, Recorder, type Write } from "../../../store/recorder.ts"
import { Gap } from "./left-out-input.ts"
import { mounted, type Mounted } from "./mounted.ts"

const SIZES: StoreSizes = { inodes: 64, dentries: 128, handles: 8, pages: 128 }
const MODE = 0o644
/** After so many saves all that came before them is on the disk for sure. */
const SETTLED = 2 * APART + 1

/** One tab whose syncs are answered. */
export function tabOn(file: DiskFile, sizes: StoreSizes = SIZES): Mounted {
  const tab = mounted(file, sizes)
  tab.store.onSync = () => tab.disk.commit()
  return tab
}
export const storeOn = (file: DiskFile): SharedStore => tabOn(file).store

/** 0, or why not all of it could be written. */
export function put(store: SharedStore, path: string, value: number, pages = 1): number {
  const h = store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, MODE)
  if (h < 0) return h
  const bytes = new Uint8Array(pages * PAGE).fill(value)
  const wrote = store.write(h, bytes, 0)
  store.close(h)
  return wrote === bytes.length ? 0 : Math.min(wrote, -Errno.NOSPC)
}
export const write = (store: SharedStore, path: string, value: number): void =>
  void put(store, path, value)
export function save(store: SharedStore, path: string, value: number): void {
  write(store, path, value)
  const errno = store.sync()
  if (errno !== 0) throw new Error(`${path} is not saved: ${errno}`)
}
export function remove(store: SharedStore, path: string): void {
  const errno = store.unlink(ROOT_INO, path)
  if (errno !== 0) throw new Error(`${path} is not deleted: ${errno}`)
}
/** No file is filled with that. */
const MIXED = 0
/** Four at a time, because some histories look at gigabytes. */
function isOneByte(bytes: Uint8Array): boolean {
  const four = Math.imul(bytes[0]!, 0x0101_0101)
  for (const word of new Int32Array(bytes.buffer)) if (word !== four) return false
  return true
}
/** What fills a file of so many pages, or the error. */
export function look(store: SharedStore, path: string, pages = 1): number {
  const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (h < 0) return h
  const bytes = new Uint8Array(pages * PAGE)
  const count = store.read(h, bytes, 0)
  const isWhole = count === bytes.length && isOneByte(bytes)
  const isAll = isWhole && store.read(h, new Uint8Array(PAGE), bytes.length) === 0
  store.close(h)
  if (count < 0) return count
  return isAll ? bytes[0]! : MIXED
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

/** `/old` is 1 and was saved long ago. `/new` has been saved again and again since. */
export function settled(): { readonly file: Recorder; readonly store: SharedStore } {
  const file = new Recorder()
  const store = storeOn(file)
  save(store, "/old", 1)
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

function afterGap(gap: Gap): MemoryFile {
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
