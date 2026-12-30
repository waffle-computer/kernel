import { PageFiles } from "../../../../kernel/page/page-files.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { Errno, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { Head, layoutOf, PAGE, type Sizes } from "../../../../kernel/tables/store.ts"
import { type PageLoader, SharedStore } from "../../../kernel/core.ts"
import type { Tables } from "../../../kernel/audit/tables.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import type { DiskFile } from "../../../../store/disk/disk-file.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import type { Calls } from "../calls.ts"
import { joinedLayout, pagesPerWrite } from "../sizes.ts"
import { type BuiltCore, rustTables } from "../../rust/volume-calls.ts"
import type { Check } from "../../rust/call-watch.ts"

export const DISK = DISK_OWNER + 1
const PROGRAMS = 1

// The store logs what it could not read or write, which these searches cause on purpose.
console.error = () => {}

export interface SearchStore
  extends
    Tables,
    Pick<Calls, "open" | "close" | "read" | "write" | "rename" | "unlink" | "saved" | "names"> {
  askSync(): number
  size(handle: number): number
  sync(): number
  onSync(): number
  canLoad(): boolean
}
export interface Mounted {
  readonly store: SearchStore
  readonly disk: SharedDisk
}

type Mount = (file: DiskFile, sizes: Sizes) => Mounted
/** The program gets a fresh realm for each search. */
export let mounted: Mount = inTypeScript

function inTypeScript(file: DiskFile, sizes: Sizes): Mounted {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK, file)
  const files = new SharedStore(memory, at, PROGRAMS)
  const store: SearchStore = {
    memory,
    at,
    w: files.w,
    onSync: files.onSync,
    canLoad: () => true,
    open: (path, flags, mode) => files.open(ROOT_INO, path, flags, mode),
    read: files.read.bind(files),
    write: files.write.bind(files),
    close: files.close.bind(files),
    size: files.size.bind(files),
    names: (handle) => {
      const names: string[] = []
      const result = files.readdir(handle, 0, (name) => {
        names.push(name)
        return true
      })
      return result < 0 ? result : names
    },
    rename: (from, to) => files.rename(ROOT_INO, from, ROOT_INO, to),
    unlink: (path) => files.unlink(ROOT_INO, path),
    sync: () => files.sync(),
    askSync: () => files.askSync(),
    saved: (ticket) => files.waitSync(ticket),
  }
  const { load, names, room } = disk.loader as Required<PageLoader>
  files.loader = {
    load: (ino, first, count) => (store.canLoad() ? load(ino, first, count) : -Errno.AGAIN),
    names: (directory) => (store.canLoad() ? names(directory) : -Errno.AGAIN),
    room: (pages) => (store.canLoad() ? room(pages) : -Errno.AGAIN),
  }
  files.onSync = () => store.onSync()
  return { store, disk }
}

/** One write in a history can need several trips through the page's staging area. */
function writeAll(
  calls: Calls,
  handle: number,
  bytes: Uint8Array,
  at: number,
  most: number,
): number {
  let written = 0
  do {
    const left = bytes.subarray(written, written + most)
    const count = calls.write(handle, left, at + written)
    if (count < 0) return written || count
    if (!Number.isInteger(count) || count > left.length || (count === 0 && left.length > 0))
      throw new Error(`write of ${left.length} bytes answered ${count}`)
    written += count
  } while (written < bytes.length)
  return written
}

/** The same volume and cache sizes. The disk Worker answers in this thread whenever its file is available. */
export function useRust(core: BuiltCore, check: Check): void {
  mounted = (file, sizes) => {
    const tables = rustTables(core, check, joinedLayout(sizes))
    const { memory, at } = tables
    const { make, answered } = tables.diskParts(() => {})
    const disk = openVolume(memory, at, DISK, file, undefined, undefined, make)
    disk.onAnswered = answered
    const calls = tables.callsWith({
      save: () => {
        const result = store.onSync()
        return result === -Errno.AGAIN || !store.canLoad() ? undefined : result
      },
      serve: () => {
        if (!store.canLoad()) return false
        disk.serveLoads()
        return true
      },
    })
    const store: SearchStore = {
      memory,
      at,
      w: new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT),
      canLoad: () => true,
      onSync: () => disk.commit(),
      sync: () => {
        const { ticket, result } = calls.save()
        if (ticket === undefined) return result
        const saved = store.onSync()
        return saved === 0 ? calls.saved(ticket) : saved
      },
      open: calls.open.bind(calls),
      close: calls.close.bind(calls),
      read: calls.read.bind(calls),
      write: (handle, bytes, at) => writeAll(calls, handle, bytes, at, pagesPerWrite(sizes) * PAGE),
      size: calls.size.bind(calls),
      names: calls.names.bind(calls),
      rename: calls.rename.bind(calls),
      unlink: calls.unlink.bind(calls),
      // The page requests a receipt even on a clean volume. A program's save_all may finish without a ticket.
      askSync() {
        const before = this.w[Head.SYNC_WANT]!
        const ticket = PageFiles.prototype.askSync.call(this)
        if (ticket !== before + 1 || this.w[Head.SYNC_WANT] !== ticket)
          throw new Error("the page did not request a save")
        return ticket
      },
      saved: calls.saved.bind(calls),
    }
    return { store, disk }
  }
}
