/// <reference lib="webworker" />
import { askLoad } from "../shared/disk-loop.ts"
import { Head, type Layout, LOAD_NAMES, PAGE } from "../shared/layout.ts"
import { SharedStore } from "../shared/shared-store.ts"
import { FileType, newStat, OpenFlag, ROOT_INO } from "../store.ts"
import { must } from "../tree-input.ts"
import { perCall, summary } from "./stats.ts"

/** A directory by its number: 0 is the top, and the others count from 1 in the order they are listed. */
export interface TreeList {
  directories: [parent: number, name: string][]
  files: [parent: number, name: string, size: number][]
  links: [parent: number, name: string, target: string][]
}
export const LargeTask = { FILL: "fill", WALK: "walk", STAT: "stat", READ: "read", SYNC: "sync", DELETE: "delete", WRITE_BIG: "writeBig", READ_BIG: "readBig", CUT_BIG: "cutBig" } as const
export type LargeTask = (typeof LargeTask)[keyof typeof LargeTask]
export interface LargeOrder {
  memory: SharedArrayBuffer
  at: Layout
  owner: number
  task: LargeTask
  tree?: TreeList
  /** Files are cut to this many bytes, where a browser gives a site little room. */
  cap: number
  mib: number
}

const NEW = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ
const MIB = 1 << 20
const BIG = "/big"
const content = new Uint8Array(new Int32Array(MIB / 4).map((_, i) => Math.imul(i, 0x9e3779b1)).buffer)
const asked = { loads: 0, loadMs: 0 }
const paths: string[] = []

function fill(store: SharedStore, { tree, cap }: LargeOrder): object {
  const started = performance.now()
  const dirs = [""]
  for (const [parent, name] of tree!.directories) {
    const path = `${dirs[parent]}/${name}`
    must(store.mkdir(ROOT_INO, path, 0o755), path)
    dirs.push(path)
  }
  let bytes = 0
  for (const [parent, name, size] of tree!.files) {
    const h = must(store.open(ROOT_INO, `${dirs[parent]}/${name}`, NEW, 0o644), name)
    const length = Math.min(size, cap)
    for (let at = 0; at < length; at += MIB) must(store.write(h, content.subarray(0, Math.min(MIB, length - at)), at), name)
    store.close(h)
    bytes += length
  }
  for (const [parent, name, target] of tree!.links) must(store.symlink(target, ROOT_INO, `${dirs[parent]}/${name}`), name)
  const synced = performance.now()
  must(store.sync(), "sync")
  return { fillMs: performance.now() - started, lastSyncMs: performance.now() - synced, mib: bytes / MIB }
}

/** Every name and what `stat` says of it, as `find` or `ls -lR` asks for them. */
function walk(store: SharedStore): object {
  paths.length = 0
  const stat = newStat()
  const directories = ["/"]
  const started = performance.now()
  while (directories.length > 0) {
    const path = directories.pop()!
    const h = must(store.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.DIRECTORY, 0), path)
    const names: string[] = []
    store.readdir(h, 2, (name) => names.push(name) > 0)
    store.close(h)
    for (const name of names) {
      const child = path === "/" ? `/${name}` : `${path}/${name}`
      must(store.stat(ROOT_INO, child, false, stat), child)
      if (stat.type === FileType.DIR) directories.push(child)
      if (stat.type === FileType.FILE) paths.push(child)
    }
  }
  return { walkMs: performance.now() - started, files: paths.length }
}

const scattered = (i: number, count: number): number => Math.imul(i + 1, 0x9e3779b1) % count >>> 0
const pathAt = (i: number): string => paths[scattered(i, paths.length) % paths.length]!
function stats(store: SharedStore): object {
  const stat = newStat()
  const timed = (picked: readonly string[]): object => {
    const once = (): number => perCall(1000, (i) => void must(store.stat(ROOT_INO, picked[i]!, true, stat), picked[i]!)) * 1e6
    const firstNs = once()
    return { firstNs, statNs: summary(Array.from({ length: 100 }, once)), pathLength: picked.reduce((sum, path) => sum + path.length, 0) / picked.length }
  }
  // Files that lie together, as in one project, and files from everywhere.
  const middle = paths.length >> 1
  return { together: timed(Array.from({ length: 1000 }, (_, i) => paths[(middle + i) % paths.length]!)), scattered: timed(Array.from({ length: 1000 }, (_, i) => pathAt(i))) }
}

/** Open and read scattered files that are only on disk. */
function read(store: SharedStore): object {
  const into = new Uint8Array(PAGE)
  const took: number[] = []
  for (let i = 0; i < 2000; i++) {
    const path = pathAt(i + 5000)
    const t = performance.now()
    const h = must(store.open(ROOT_INO, path, OpenFlag.READ, 0), path)
    must(store.read(h, into, 0), path)
    store.close(h)
    took.push(performance.now() - t)
  }
  return { readFileMs: summary(took) }
}

/** Change one small file and sync, as an editor does. */
function sync(store: SharedStore): object {
  const took: number[] = []
  const h = must(store.open(ROOT_INO, "/changed", NEW, 0o644), "open")
  for (let i = 0; i < 100; i++) {
    must(store.write(h, content.subarray(i, i + 100), i * 100), "write")
    const t = performance.now()
    must(store.sync(), "sync")
    took.push(performance.now() - t)
  }
  store.close(h)
  return { syncMs: summary(took) }
}

/** Delete two of three files, as an update of many packages does. What stays is spread over the whole volume. */
function remove(store: SharedStore): object {
  const started = performance.now()
  for (const [i, path] of paths.entries()) if (i % 3 !== 0) must(store.unlink(ROOT_INO, path), path)
  const deleteMs = performance.now() - started
  const t = performance.now()
  must(store.sync(), "sync")
  return { deleteMs, syncMs: performance.now() - t }
}

function writeBig(store: SharedStore, { mib }: LargeOrder): object {
  const h = must(store.open(ROOT_INO, BIG, NEW, 0o644), BIG)
  const started = performance.now()
  for (let i = 0; i < mib; i++) must(store.write(h, content, i * MIB), "write")
  must(store.sync(), "sync")
  const written = performance.now() - started
  const syncs: number[] = []
  for (let i = 0; i < 100; i++) {
    must(store.write(h, content.subarray(0, PAGE), (scattered(i, mib * 256) % (mib * 256)) * PAGE), "write")
    const t = performance.now()
    must(store.sync(), "sync")
    syncs.push(performance.now() - t)
  }
  store.close(h)
  return { writeMs: written, writeMibS: mib / (written / 1000), syncOnePageMs: summary(syncs) }
}
function readBig(store: SharedStore, { mib }: LargeOrder): object {
  const h = must(store.open(ROOT_INO, BIG, OpenFlag.READ, 0), BIG)
  const into = new Uint8Array(MIB)
  const pages: number[] = []
  for (let i = 0; i < 1000; i++) {
    const t = performance.now()
    must(store.read(h, into.subarray(0, PAGE), (scattered(i + 7000, mib * 256) % (mib * 256)) * PAGE), "read")
    pages.push(performance.now() - t)
  }
  const started = performance.now()
  for (let i = 0; i < mib; i++) if (must(store.read(h, into, i * MIB), "read") !== MIB) throw new Error("short read")
  const took = performance.now() - started
  store.close(h)
  return { readOnePageMs: summary(pages), readMs: took, readMibS: mib / (took / 1000) }
}
function cutBig(store: SharedStore, { mib }: LargeOrder): object {
  const timed = (what: () => number): number => {
    const t = performance.now()
    must(what(), "cut")
    return performance.now() - t
  }
  const h = must(store.open(ROOT_INO, BIG, OpenFlag.WRITE | OpenFlag.READ, 0), BIG)
  const halveMs = timed(() => store.truncate(h, (mib / 2) * MIB))
  const syncHalfMs = timed(() => store.sync())
  store.close(h)
  const deleteMs = timed(() => store.unlink(ROOT_INO, BIG))
  return { halveMs, syncHalfMs, deleteMs, syncDeletedMs: timed(() => store.sync()) }
}

const TASKS: Record<LargeTask, (store: SharedStore, order: LargeOrder) => object> = {
  [LargeTask.FILL]: fill, [LargeTask.WALK]: walk, [LargeTask.STAT]: stats, [LargeTask.READ]: read, [LargeTask.SYNC]: sync, [LargeTask.DELETE]: remove,
  [LargeTask.WRITE_BIG]: writeBig, [LargeTask.READ_BIG]: readBig, [LargeTask.CUT_BIG]: cutBig,
}
let store: SharedStore | undefined
addEventListener("message", ({ data }: MessageEvent<LargeOrder>) => {
  try {
    if (!store) {
      const made = new SharedStore(data.memory, data.at, data.owner)
      made.onSync = () => made.waitSync(made.askSync())
      const timed = (ino: number, first: number, count: number): number => {
        const t = performance.now()
        const errno = askLoad(made.w, made.owner, ino, first, count)
        asked.loads++
        asked.loadMs += performance.now() - t
        return errno
      }
      made.loader = { load: timed, names: (directory) => timed(directory, LOAD_NAMES, 0) }
      store = made
    }
    Object.assign(asked, { loads: 0, loadMs: 0 })
    const found = TASKS[data.task](store, data)
    const w = store.w
    postMessage({ done: { ...found, ...asked, inodes: w[Head.INODE_HIGH], dentries: w[Head.DENTRY_HIGH], pagesLeft: w[Head.PAGES_LEFT] } })
  } catch (error) {
    const { message, stack } = error as Error
    postMessage({ error: `${message}\n${stack}` })
  }
})
