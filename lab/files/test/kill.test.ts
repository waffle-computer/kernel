import { expect, test } from "bun:test"
import { check } from "../src/shared/check.ts"
import { Head, layoutOf } from "../src/shared/layout.ts"
import { SharedStore } from "../src/shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO, SOURCE_WORDS, Store } from "../src/store.ts"
import { setSource } from "./elsewhere.ts"

class Stopped extends Error {}
const DEAD = 2
const NEXT = 3
/** A Worker that stops for good before or after one of the words it changes. */
class DoomedStore extends SharedStore {
  steps = 0
  stopAt = Infinity
  private step(): void {
    if (this.steps++ === this.stopAt) throw new Stopped()
  }
  protected override set(address: number, value: number): void {
    this.step()
    super.set(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
}

/** False when the change ended before its step `at`. */
function stopAt(store: DoomedStore, at: number, change: (store: Store) => void): boolean {
  store.stopAt = at
  try {
    change(store)
    return false
  } catch (error) {
    if (!(error instanceof Stopped)) throw error
    return true
  }
}

const LONG = "a-long-name-".repeat(9)
function change(s: Store, path: string, hash: number | undefined, size: number): void {
  const h = s.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  setSource(s as SharedStore, h, hash === undefined ? undefined : new Int32Array(SOURCE_WORDS).fill(hash), size)
}
const changes: Record<string, (s: Store) => void> = {
  create: (s) => void s.open(ROOT_INO, "/d/new", OpenFlag.CREAT | OpenFlag.WRITE, 0o644),
  "create with a long name": (s) => void s.open(ROOT_INO, `/d/${LONG}`, OpenFlag.CREAT | OpenFlag.WRITE, 0o644),
  mkdir: (s) => void s.mkdir(ROOT_INO, "/d/sub", 0o755),
  unlink: (s) => void s.unlink(ROOT_INO, "/d/a"),
  "rename over": (s) => void s.rename(ROOT_INO, "/d/a", ROOT_INO, "/d/b"),
  "rename a directory": (s) => void s.rename(ROOT_INO, "/d/e", ROOT_INO, "/moved"),
  link: (s) => void s.link(ROOT_INO, "/d/a", ROOT_INO, "/d/linked"),
  "write over many pages": (s) => void s.write(s.open(ROOT_INO, "/d/a", OpenFlag.WRITE, 0), new Uint8Array(30_000).fill(9), 100),
  "append within the last page": (s) => void s.write(s.open(ROOT_INO, "/d/b", OpenFlag.WRITE | OpenFlag.APPEND, 0), new Uint8Array(50).fill(77), -1),
  "say what the contents are": (s) => void change(s, "/d/elsewhere", 2, 77),
  "say it for the first time": (s) => void change(s, "/d/empty", 2, 77),
  "say that the contents are there": (s) => void change(s, "/d/elsewhere", undefined, 0),
  "empty a file whose contents are elsewhere": (s) => void s.truncate(s.open(ROOT_INO, "/d/elsewhere", OpenFlag.WRITE, 0), 0),
  "open it to write it anew": (s) => void s.open(ROOT_INO, "/d/elsewhere", OpenFlag.WRITE | OpenFlag.TRUNC, 0),
  "unlink a file whose contents are elsewhere": (s) => void s.unlink(ROOT_INO, "/d/elsewhere"),
  truncate: (s) => void s.truncate(s.open(ROOT_INO, "/d/a", OpenFlag.WRITE, 0), 5000),
}

function look(store: Store): string {
  const s = newStat()
  const seen = ["/d/a", "/d/b", "/d/new", `/d/${LONG}`, "/d/sub", "/d/e/x", "/moved/x", "/d/linked", "/d/elsewhere", "/d/empty"].map((path) => {
    const errno = store.stat(ROOT_INO, path, false, s)
    if (errno < 0) return `${path.slice(0, 12)} ${errno}`
    if (s.type === 3) return `${path} dir ${s.nlink}`
    const h = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    const bytes = new Uint8Array(s.size)
    store.read(h, bytes, 0)
    store.close(h)
    return `${path.slice(0, 12)} ${s.ino} ${s.nlink} ${s.size} ${Bun.hash(bytes)} ${s.aux === 0 ? "" : s.source}`
  })
  return seen.join("\n")
}
function fresh(pages = 256): { dead: DoomedStore; next: SharedStore } {
  const at = layoutOf({ inodes: 64, dentries: 128, handles: 32, pages })
  const memory = new SharedArrayBuffer(at.bytes)
  SharedStore.format(memory, at, false)
  const next = new SharedStore(memory, at, NEXT)
  next.mkdir(ROOT_INO, "/d", 0o755)
  next.mkdir(ROOT_INO, "/d/e", 0o755)
  for (const [path, size] of [["/d/a", 20_000], ["/d/b", 9000], ["/d/e/x", 10]] as const) {
    const h = next.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    next.write(h, new Uint8Array(size).fill(size & 255), 0)
    next.close(h)
  }
  for (const path of ["/d/elsewhere", "/d/empty"]) next.close(next.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644))
  const h = next.open(ROOT_INO, "/d/elsewhere", OpenFlag.WRITE, 0)
  setSource(next, h, new Int32Array(SOURCE_WORDS).fill(1), 33)
  next.close(h)
  return { dead: new DoomedStore(memory, at, DEAD), next }
}

test.each(Object.keys(changes))("a Worker stopped at any step of %s leaves the old state or the new one", (name) => {
  const before = look(fresh().next)
  const whole = fresh()
  changes[name]!(whole.next)
  const after = look(whole.next)
  let old = 0
  let done = 0
  for (let at = 0; ; at++) {
    const { dead, next } = fresh()
    if (!stopAt(dead, at, changes[name]!)) break
    next.recover(DEAD)
    expect(check(next)).toEqual([])
    const seen = look(next)
    if (seen === before) old++
    else if (seen === after) done++
    // A write opens its file first, and only a stopped Worker's handles are closed again.
    else throw new Error(`stopped at step ${at}: neither old nor new\n${seen}`)
  }
  expect(old).toBeGreaterThan(5)
  expect(done).toBeGreaterThan(0)
})

test("bytes of an append that was cut short never show when the file grows later", () => {
  for (let at = 0; ; at++) {
    const { dead, next } = fresh()
    if (!stopAt(dead, at, changes["append within the last page"]!)) break
    next.recover(DEAD)
    const h = next.open(ROOT_INO, "/d/b", OpenFlag.READ | OpenFlag.WRITE, 0)
    const size = next.size(h)
    next.truncate(h, 9200)
    const bytes = new Uint8Array(9200)
    next.read(h, bytes, 0)
    expect(bytes.subarray(size).every((b) => b === 0)).toBe(true)
  }
})

test("a Worker that was retired can change nothing more, and what it held is free", () => {
  const { dead, next } = fresh()
  const h = dead.open(ROOT_INO, "/d/a", OpenFlag.READ, 0)
  expect(dead.flock(h, 2)).toBe(0)
  const mine = next.open(ROOT_INO, "/d/a", OpenFlag.READ, 0)
  expect(next.flock(mine, 2)).toBe(-6)
  next.retire(DEAD)
  expect(next.flock(mine, 2)).toBe(0)
  expect(check(next)).toEqual([])
  // It wins the lock once more and is gone before it gives it back.
  Atomics.store(next.w, Head.LOCK, DEAD)
  expect(next.mkdir(ROOT_INO, "/after", 0o755)).toBe(0)
  expect(Atomics.load(next.w, Head.LOCK)).toBe(0)
})

test.each(Object.keys(changes))("a Worker whose %s threw at any step can go on, and so can others", (name) => {
  for (let at = 0; ; at++) {
    const { dead, next } = fresh()
    if (!stopAt(dead, at, changes[name]!)) break
    dead.stopAt = Infinity
    // No rollback: the next call of the same Worker has to notice.
    expect(dead.mkdir(ROOT_INO, "/after", 0o755)).toBe(0)
    expect(check(next)).toEqual([])
    expect(next.rmdir(ROOT_INO, "/after")).toBe(0)
  }
})

test("a Worker stopped while it frees a large file leaves the whole file or none of it", () => {
  const large = 600 * 4096
  let gone = 0
  let there = 0
  for (let at = 0; ; at += 61) {
    const { dead, next } = fresh(1024)
    const h = next.open(ROOT_INO, "/d/large", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    next.write(h, new Uint8Array(large).fill(5), 0)
    next.close(h)
    if (!stopAt(dead, at, (s) => void s.unlink(ROOT_INO, "/d/large"))) break
    next.recover(DEAD)
    expect(check(next)).toEqual([])
    const s = newStat()
    if (next.stat(ROOT_INO, "/d/large", true, s) < 0) gone++
    else there++
  }
  expect(there).toBeGreaterThan(0)
  expect(gone).toBeGreaterThan(10)
})
