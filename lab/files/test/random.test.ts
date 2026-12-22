import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { check } from "../src/shared/check.ts"
import type { SharedDisk } from "../src/shared/disk.ts"
import { Head, layoutOf, Sizes } from "../src/shared/layout.ts"
import { openVolume } from "../src/shared/volume.ts"
import { MemoryFile } from "./memory-file.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { Errno, LockKind, newStat, OpenFlag, ROOT_INO, Store } from "../src/store.ts"
import { TreeStore } from "../src/tree-store.ts"

const SIZES: Sizes = { inodes: 512, dentries: 1024, handles: 64, pages: 4096 }
/** Far less than the test's files hold, so that pages leave memory and come back all the time. */
const FEW_PAGES: Sizes = { ...SIZES, pages: 192 }
interface Volume { store: SharedStore; disk?: SharedDisk; files?: [MemoryFile, MemoryFile] }
function shared(durable: boolean): Volume {
  const at = layoutOf(SIZES)
  const memory = new SharedArrayBuffer(at.bytes)
  if (durable) return volume([new MemoryFile(), new MemoryFile()], FEW_PAGES)
  SharedStore.format(memory, at, false)
  return { store: new SharedStore(memory, at, 1) }
}
/** The disk "Worker" runs inside `sync`, so one thread can test both. */
function volume(files: [MemoryFile, MemoryFile], sizes: Sizes): Volume {
  const at = layoutOf(sizes)
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, 9, files)
  disk.checkpointAt = 1 << 20
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = { load: (ino, first, count) => disk.load(ino, first, count) }
  return { store, disk, files }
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

test.each([[1, false], [2, false], [3, true], [4, true], [5, false], [6, true], [7, true], [8, true]] as const)("the shared store answers as the tree does, seed %p, durable %p", (seed, durable) => {
  const r = random(seed)
  const { store, disk, files } = shared(durable)
  const stores: Store[] = [new TreeStore(), store]
  /** Pictures at each commit. A crash must show the last one, or the one being written. */
  let lastCommit = picture(store)
  let crashes = 0
  let room = 0
  // A write that finds no free page commits by itself, with the state from before that write. The picture comes after
  // the commit: taking it reads files, and before the commit there may be no room to bring their pages in.
  /** Disk work inside one step. A call that asks again without end must fail here, not hang. */
  let asked = 0
  let step = "start"
  const ask = (what: string): void => {
    if (++asked > 20_000) throw new Error(`${step}: still asking for ${what}. Pages free: ${store.w[Head.PAGES_LEFT]}, commits for room: ${room}, changed: ${[Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES].map((at) => store.w[at])}`)
  }
  const commitForRoom = (): number => {
    ask("room")
    room++
    const errno = disk!.commit()
    lastCommit = picture(store)
    return errno
  }
  if (disk) {
    store.onSync = commitForRoom
    // As the disk Worker does it: a page can only come in once unsaved ones have been saved.
    store.loader = {
      load: (ino, first, count) => {
        ask(`page ${first} (${count}) of file ${ino}`)
        const errno = disk.load(ino, first, count)
        if (errno !== -Errno.NOSPC) return errno
        commitForRoom()
        return disk.load(ino, first, count)
      },
    }
  }
  const crash = (now: string): void => {
    for (const odds of [0, 3, 7, 10]) {
      const after = volume(files!.map((file) => file.crashed(() => r(10) < odds)) as [MemoryFile, MemoryFile], SIZES)
      expect(check(after.store)).toEqual([])
      const seen = picture(after.store)
      if (seen !== lastCommit && seen !== now) throw new Error(`crash at ${crashes} shows a state that never was`)
      crashes++
    }
  }
  const open: number[][] = []
  const path = (): string => {
    const depth = 1 + r(3)
    return `/${Array.from({ length: depth }, () => NAMES[r(NAMES.length)]).join("/")}`
  }
  const both = (what: string, run: (store: Store, which: number) => string | number): void => {
    const [a, b] = stores.map(run)
    if (a !== b) throw new Error(`${what}: tree ${a}, shared ${b}`)
  }
  for (let i = 0; i < 6000; i++) {
    const p = path()
    const q = path()
    const at = r(3) === 0 ? r(80_000) : r(9000)
    const bytes = new Uint8Array(1 + (r(8) === 0 ? r(60_000) : r(6000))).map((_, k) => (k * 7 + i) & 255)
    const h = open.length > 0 ? open[r(open.length)]! : undefined
    const kind = r(15)
    asked = 0
    step = `step ${i}, kind ${kind}, ${bytes.length} bytes at ${at}`
    if (process.env.TRACE) writeFileSync(process.env.TRACE, step)
    switch (kind) {
      case 0: case 1: both(`mkdir ${p}`, (s) => s.mkdir(ROOT_INO, p, 0o755)); break
      case 2: case 3: case 4: {
        const flags = OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ | (r(3) === 0 ? OpenFlag.TRUNC : 0) | (r(5) === 0 ? OpenFlag.EXCL : 0) | (r(5) === 0 ? OpenFlag.APPEND : 0)
        const got = stores.map((s) => s.open(ROOT_INO, p, flags, 0o644))
        if ((got[0]! < 0 || got[1]! < 0) && got[0] !== got[1]) throw new Error(`open ${p}: ${got}`)
        if (got[0]! >= 0) open.push(got)
        break
      }
      case 5: case 6: case 7: if (h) both(`write ${at}+${bytes.length}`, (s, k) => s.write(h[k]!, bytes, r(1) + at)); break
      case 8: if (h) both("read", (s, k) => { const into = new Uint8Array(9000); const n = s.read(h[k]!, into, at); return `${n} ${Bun.hash(into)}` }); break
      case 9: if (h) { both("close", (s, k) => s.close(h[k]!)); open.splice(open.indexOf(h), 1) } break
      case 10: both(`unlink ${p}`, (s) => s.unlink(ROOT_INO, p)); break
      case 11: both(`rmdir ${p}`, (s) => s.rmdir(ROOT_INO, p)); break
      case 12: both(`rename ${p} ${q}`, (s) => s.rename(ROOT_INO, p, ROOT_INO, q)); break
      case 13: if (r(2) === 0) both(`link ${p} ${q}`, (s) => s.link(ROOT_INO, p, ROOT_INO, q)); else both(`symlink ${p}`, (s) => s.symlink(q, ROOT_INO, p)); break
      case 14: if (h) { if (r(2) === 0) both(`truncate ${at}`, (s, k) => s.truncate(h[k]!, at)); else both("flock", (s, k) => s.flock(h[k]!, [LockKind.SHARED, LockKind.EXCLUSIVE, LockKind.UNLOCK][at % 3]!)) } break
    }
    if (open.length > 20) { const o = open.shift()!; both("close", (s, k) => s.close(o[k]!)) }
    if (disk && r(40) === 0) {
      const now = picture(store)
      const files2 = files!.map((file) => file.flush)
      // Crash at every flush of this commit, just before it takes effect.
      files!.forEach((file, k) => (file.flush = () => { if (crashes < 400) crash(now); files2[k]!.call(file) }))
      store.onSync = () => disk.commit()
      expect(store.sync()).toBe(0)
      store.onSync = commitForRoom
      files!.forEach((file, k) => (file.flush = files2[k]!))
      lastCommit = now
      if (crashes < 400) crash(now)
    }
    if (i % 500 === 499) {
      expect(check(stores[1] as SharedStore)).toEqual([])
      expect(picture(stores[1]!)).toBe(picture(stores[0]!))
    }
  }
  for (const h of open) both("close", (s, k) => s.close(h[k]!))
  expect(check(stores[1] as SharedStore)).toEqual([])
  if (disk) console.log(`seed ${seed}: ${disk.commits} commits, ${disk.checkpoints} checkpoints, ${crashes} crashes checked, ${room} commits for room, ${disk.evicted} pages out, ${disk.loaded} in, log ${disk.log.written} bytes`)
})
