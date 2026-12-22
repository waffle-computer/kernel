import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { check, checkDisk } from "../src/shared/check.ts"
import type { SharedDisk } from "../src/shared/disk.ts"
import { Head, layoutOf, Sizes } from "../src/shared/layout.ts"
import { Space } from "../src/shared/space.ts"
import { openVolume } from "../src/shared/volume.ts"
import { MemoryFile } from "./memory-file.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { Errno, LockKind, newStat, OpenFlag, ROOT_INO, Store } from "../src/store.ts"
import { TreeStore } from "../src/tree-store.ts"

const SIZES: Sizes = { inodes: 512, dentries: 1024, handles: 64, pages: 4096 }
/** Far less than the test's files hold, so that pages leave memory and come back all the time. */
const FEW_PAGES: Sizes = { ...SIZES, pages: 192 }
/** Fewer rows than there are files, so that directories leave memory and come back all the time. */
const FEW_NAMES: Sizes = { ...FEW_PAGES, inodes: 96, dentries: 256 }
/** Whoever has a file open keeps everything in the directories above it in memory. */
const OPEN_MOST = 20
const OPEN_MOST_WITH_FEW_NAMES = 4
/** `FULL` is a volume whose file cannot grow for a while, again and again. `NAMES` is one with few rows in memory. */
const Kind = { MEMORY: "memory", DURABLE: "durable", FULL: "full", NAMES: "names" } as const
type Kind = (typeof Kind)[keyof typeof Kind]
interface Volume { store: SharedStore; disk: SharedDisk; file: MemoryFile }
function inMemory(): SharedStore {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  return new SharedStore(memory, at, 1)
}
/** The disk "Worker" runs inside `sync`, so one thread can test both. */
function volume(file: MemoryFile, sizes: Sizes): Volume {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, file)
  disk.checkpointAt = 1 << 13
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return { store, disk, file }
}
function random(seed: number): (below: number) => number {
  let x = seed
  return (below) => {
    x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return (((x ^ (x >>> 13)) >>> 0) / 2 ** 32 * below) | 0
  }
}
const LONG = "a-name-that-is-longer-than-twenty-eight-bytes-".repeat(3)
const NAMES = ["a", "b", "c", "dd", LONG, `${LONG}2`]

/** Everything a program could see, as one text. */
function picture(store: Store, dir = "/"): string {
  const out: string[] = []
  const visit = (path: string): void => {
    const handle = store.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    const names: string[] = []
    store.readdir(handle, 0, (name) => (names.push(name), true))
    store.close(handle)
    out.push(`${path} -> ${names.join(",")}`)
    for (const name of names.slice(2)) {
      const at = `${path === "/" ? "" : path}/${name}`
      const s = newStat()
      store.stat(ROOT_INO, at, false, s)
      let body = ""
      if (s.type === 4) {
        const h = store.open(ROOT_INO, at, OpenFlag.READ, 0)
        const bytes = new Uint8Array(s.size + 10)
        const n = store.read(h, bytes, 0)
        body = `${n}:${Bun.hash(bytes.subarray(0, Math.max(0, n)))}`
        store.close(h)
      }
      if (s.type === 7) body = String(store.readlink(ROOT_INO, at))
      out.push(`${at} ${s.type} ${s.mode.toString(8)} ${s.nlink} ${s.size} ${body}`)
      if (s.type === 3) visit(at)
    }
  }
  visit(dir)
  return out.join("\n")
}

/** The first lines that only one of two pictures has. */
function difference(seen: string, wanted: string): string {
  const only = (a: string, b: string): string[] => {
    const lines = new Set(b.split("\n"))
    return a.split("\n").filter((line) => !lines.has(line)).slice(0, 4).map((line) => line.replaceAll(LONG, "LONG"))
  }
  return `there ${JSON.stringify(only(seen, wanted))}, missing ${JSON.stringify(only(wanted, seen))}`
}

const SEEDS = [[1, Kind.MEMORY], [2, Kind.DURABLE], [3, Kind.DURABLE], [4, Kind.DURABLE], [5, Kind.FULL], [6, Kind.FULL], [7, Kind.FULL], [8, Kind.DURABLE], [9, Kind.NAMES], [10, Kind.NAMES], [11, Kind.NAMES]] as const
test.each(SEEDS)("the shared store answers as the tree does, seed %p, %p", (seed, kind) => {
  const r = random(seed)
  const opened = kind === Kind.MEMORY ? undefined : volume(new MemoryFile(), kind === Kind.NAMES ? FEW_NAMES : FEW_PAGES)
  const store = opened?.store ?? inMemory()
  const tree = new TreeStore()
  /** The picture of the last commit. A crash must show that, or the one being written. */
  let saved = picture(store)
  let crashes = 0
  let crashedAtFlush = 0
  let refused = 0
  let failedCommits = 0
  /** Disk work inside one step. A call that asks again without end must fail here, not hang. */
  let asked = 0
  let step = "start"
  const ask = (what: string): void => {
    if (++asked > 20_000) throw new Error(`${step}: still asking for ${what}. Pages free: ${store.w[Head.PAGES_LEFT]}, changed: ${[Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES].map((at) => store.w[at])}`)
  }
  const crash = (file: MemoryFile, now: string): void => {
    for (const odds of [0, 3, 7, 10]) {
      const after = volume(file.crashed(() => r(10) < odds, r(2) === 0), SIZES)
      expect(check(after.store)).toEqual([])
      expect(checkDisk(after.store, after.disk)).toEqual([])
      const seen = picture(after.store)
      if (seen !== saved && seen !== now) {
        const { commits, checkpoints, log } = opened!.disk
        throw new Error(`${step}: crash ${crashes} (${odds} of 10 kept) shows a state that never was. ${commits} commits, ${checkpoints} new logs, ${log.length} bytes. Against the last commit: ${difference(seen, saved)}. Against now: ${difference(seen, now)}`)
      }
      crashes++
    }
  }
  /** Disk work that may save what there is now, with a crash at some of its flushes, just before they take effect. */
  const saving = ({ disk, file }: Volume, work: () => number): number => {
    const now = picture(store)
    const { flush } = MemoryFile.prototype
    file.flush = () => {
      if (crashes < 1200 && r(4) === 0) {
        crashedAtFlush++
        crash(file, now)
      }
      flush.call(file)
    }
    const errno = work()
    file.flush = flush
    expect(checkDisk(store, disk, hogged.length)).toEqual([])
    if (errno === 0) saved = now
    else failedCommits++
    if (crashes < 1200 && r(8) === 0) crash(file, now)
    return errno
  }
  /** Let the volume's file grow no more and take nearly all blocks it has free, or end that. */
  const hogged: number[] = []
  // No file has these, so they must not get into the map on disk either.
  if (opened) opened.disk.space.picture = () => {
    const bits = Space.prototype.picture.call(opened.disk.space)
    for (const block of hogged) bits[block >> 5]! &= ~(1 << (block & 31))
    return bits
  }
  const toggleRoom = ({ disk: { space }, file }: Volume): void => {
    if (file.limit !== Infinity) {
      file.limit = Infinity
      for (const block of hogged.splice(0)) space.release(block)
      return
    }
    file.limit = file.data.length
    try {
      for (;;) {
        const run = space.take(256)
        for (let i = 0; i < run.count; i++) hogged.push(run.block + i)
      }
    } catch {
      for (const block of hogged.splice(0, r(60))) space.release(block)
    }
  }
  if (opened) {
    // A write that finds no free page commits by itself, with the state from before that write.
    store.onSync = () => {
      ask("room")
      return saving(opened, () => opened.disk.commit())
    }
    store.loader = {
      load: (ino, first, count) => {
        ask(`page ${first} (${count}) of file ${ino}`)
        return opened.disk.load(ino, first, count)
      },
      names: (directory) => {
        ask(`names of row ${directory}`)
        return opened.disk.loader.names(directory)
      },
      // Written and not flushed, so a crash still shows the last commit. With too much of that it is a commit after all.
      room: (pages) => {
        ask("room in memory")
        let errno = 0
        saving(opened, () => {
          const { flushes } = opened.disk
          errno = opened.disk.loader.room!(pages)
          return opened.disk.flushes === flushes ? 1 : errno
        })
        return errno
      },
    }
  }
  const open: number[][] = []
  const openMost = kind === Kind.NAMES ? OPEN_MOST_WITH_FEW_NAMES : OPEN_MOST
  const path = (): string => {
    const depth = 1 + r(3)
    return `/${Array.from({ length: depth }, () => NAMES[r(NAMES.length)]).join("/")}`
  }
  /** What the disk has no room for did not happen, so the tree does not hear of it. */
  const both = (what: string, run: (store: Store, which: number) => string | number): void => {
    const b = run(store, 1)
    if (b === -Errno.NOSPC && kind === Kind.FULL) {
      refused++
      return
    }
    const a = run(tree, 0)
    if (a !== b) throw new Error(`${step} ${what}: tree ${a}, shared ${b}`)
  }
  for (let i = 0; i < 6000; i++) {
    const p = path()
    const q = path()
    const at = r(3) === 0 ? r(80_000) : r(9000)
    const bytes = new Uint8Array(1 + (r(8) === 0 ? r(60_000) : r(6000))).map((_, k) => (k * 7 + i) & 255)
    const h = open.length > 0 ? open[r(open.length)]! : undefined
    const what = r(15)
    asked = 0
    step = `step ${i}, kind ${what}, ${bytes.length} bytes at ${at}`
    if (process.env.TRACE) writeFileSync(process.env.TRACE, step)
    switch (what) {
      case 0: case 1: both(`mkdir ${p}`, (s) => s.mkdir(ROOT_INO, p, 0o755)); break
      case 2: case 3: case 4: {
        const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ | (r(3) === 0 ? OpenFlag.TRUNC : 0) | (r(5) === 0 ? OpenFlag.EXCL : 0) | (r(5) === 0 ? OpenFlag.APPEND : 0)
        const got = [0, 0]
        both(`open ${p}`, (s, k) => Math.min(0, (got[k] = s.open(ROOT_INO, p, flags, 0o644))))
        if (got[0]! > 0) open.push(got)
        break
      }
      case 5: case 6: case 7: if (h) both(`write ${at}+${bytes.length}`, (s, k) => s.write(h[k]!, bytes, at)); break
      case 8: if (h) both("read", (s, k) => { const into = new Uint8Array(9000); const n = s.read(h[k]!, into, at); return `${n} ${Bun.hash(into)}` }); break
      case 9: if (h) { both("close", (s, k) => s.close(h[k]!)); open.splice(open.indexOf(h), 1) } break
      case 10: both(`unlink ${p}`, (s) => s.unlink(ROOT_INO, p)); break
      case 11: both(`rmdir ${p}`, (s) => s.rmdir(ROOT_INO, p)); break
      case 12: both(`rename ${p} ${q}`, (s) => s.rename(ROOT_INO, p, ROOT_INO, q)); break
      case 13: if (r(2) === 0) both(`link ${p} ${q}`, (s) => s.link(ROOT_INO, p, ROOT_INO, q)); else both(`symlink ${p}`, (s) => s.symlink(q, ROOT_INO, p)); break
      case 14: if (h) { if (r(2) === 0) both(`truncate ${at}`, (s, k) => s.truncate(h[k]!, at)); else both("flock", (s, k) => s.flock(h[k]!, [LockKind.SHARED, LockKind.EXCLUSIVE, LockKind.UNLOCK][at % 3]!)) } break
    }
    if (open.length > openMost) { const o = open.shift()!; both("close", (s, k) => s.close(o[k]!)) }
    if (opened && kind === Kind.FULL && r(150) === 0) toggleRoom(opened)
    if (opened && r(40) === 0) {
      const errno = saving(opened, () => opened.disk.commit())
      if (kind !== Kind.FULL || opened.file.limit === Infinity) expect(errno).toBe(0)
    }
    // A step of a new log commits only when it is the last one. What a crash may show is the same.
    if (opened && r(10) === 0) saving(opened, () => { const { commits } = opened.disk; opened.disk.step(); return opened.disk.commits === commits ? 1 : 0 })
    if (i % 500 === 499) {
      expect(check(store)).toEqual([])
      expect(picture(store)).toBe(picture(tree))
    }
  }
  if (opened && opened.file.limit !== Infinity) toggleRoom(opened)
  for (const h of open) both("close", (s, k) => s.close(h[k]!))
  expect(check(store)).toEqual([])
  if (!opened) return
  expect(saving(opened, () => opened.disk.commit())).toBe(0)
  expect(picture(store)).toBe(picture(tree))
  const { disk, file } = opened
  if (kind === Kind.NAMES) expect(disk.names.evicted).toBeGreaterThan(100)
  console.log(`seed ${seed}, ${kind}: ${disk.commits} commits, ${failedCommits} without one, ${refused} calls refused, ${disk.checkpoints} new logs, ${crashes} crashes checked, ${crashedAtFlush} flushes cut, ${disk.evicted} pages out, ${disk.loaded} in, ${disk.names.evicted} directories out, ${disk.names.brought} in, file ${file.data.length >> 20} MiB`)
})
