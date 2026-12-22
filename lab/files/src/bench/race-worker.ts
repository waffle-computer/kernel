/// <reference lib="webworker" />
import { Layout } from "../shared/layout.ts"
import { ReadMode, SharedStore } from "../shared/shared-store.ts"
import { Errno, LockKind, newStat, OpenFlag, ROOT_INO } from "../store.ts"

export interface RaceOrder {
  memory: SharedArrayBuffer
  at: Layout
  owner: number
  role: string
  me: number
  rounds: number
  mode: ReadMode
  /** Word 0 starts everybody, word 1 tells the readers to stop. */
  gate: SharedArrayBuffer
  lock?: string
}
type Result = Record<string, number | string>
const RDWR = OpenFlag.READ | OpenFlag.WRITE
const CREATE = RDWR | OpenFlag.CREAT

class Racer {
  readonly s: SharedStore
  readonly gate: Int32Array
  private x: number
  constructor(readonly o: RaceOrder) {
    this.s = new SharedStore(o.memory, o.at, o.owner)
    this.s.readMode = o.mode
    this.gate = new Int32Array(o.gate)
    this.x = o.me * 7919 + 13
  }
  r(below: number): number {
    this.x = (Math.imul(this.x ^ (this.x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((((this.x ^ (this.x >>> 13)) >>> 0) / 2 ** 32) * below) | 0
  }
  over(): boolean {
    return Atomics.load(this.gate, 1) !== 0
  }
  need(value: number, what: string): number {
    if (value < 0) throw new Error(`${what}: ${value}`)
    return value
  }
  open(path: string, flags: number): number {
    return this.s.open(ROOT_INO, path, flags, 0o644)
  }

  // Records [me, sequence, length, me...] appended by everybody at once.
  append(): Result {
    const h = this.need(this.open("/log", CREATE | OpenFlag.APPEND), "open")
    for (let i = 0; i < this.o.rounds; i++) {
      const words = new Int32Array(3 + this.r(i % 8 === 0 ? 3000 : 100)).fill(this.o.me)
      words[1] = i
      words[2] = words.length
      const n = this.s.write(h, new Uint8Array(words.buffer), -1)
      if (n !== words.length * 4) throw new Error(`append ${n}`)
    }
    this.s.close(h)
    return { appended: this.o.rounds }
  }
  /** Reads the growing file from the start: at any time it must be whole records in each writer's order. */
  appendReader(): Result {
    const h = this.need(this.open("/log", CREATE), "open")
    const bytes = new Uint8Array(1 << 24)
    let looks = 0
    let grew = 0
    let last = 0
    while (!this.over()) {
      const n = this.need(this.s.read(h, bytes, 0), "read")
      const records = countRecords(new Int32Array(bytes.buffer, 0, n >> 2), n)
      if (records < last) throw new Error(`file went from ${last} to ${records} records`)
      if (records > last) grew++
      last = records
      looks++
    }
    return { looks, grew, retries: this.s.retries }
  }

  exclusive(): Result {
    let won = 0
    for (let i = 0; i < this.o.rounds; i++) {
      const h = this.open(`/only-${i}`, CREATE | OpenFlag.EXCL)
      if (h > 0) {
        won++
        this.s.close(h)
      } else if (h !== -Errno.EXIST) throw new Error(`O_EXCL ${h}`)
    }
    return { won }
  }

  // The file "/current" is replaced by rename. Its bytes all equal its version, its size follows from it.
  replace(): Result {
    for (let i = 1; i <= this.o.rounds; i++) {
      const h = this.need(this.open(`/new-${this.o.me}`, CREATE | OpenFlag.TRUNC), "open new")
      this.s.write(h, new Uint8Array(sizeOf(i & 255)).fill(i & 255), 0)
      this.s.close(h)
      this.need(this.s.rename(ROOT_INO, `/new-${this.o.me}`, ROOT_INO, "/current"), "rename")
    }
    return { replaced: this.o.rounds }
  }
  replaceReader(): Result {
    const bytes = new Uint8Array(40_000)
    const st = newStat()
    let looks = 0
    let versions = 0
    let before = -1
    while (!this.over()) {
      const h = this.need(this.open("/current", OpenFlag.READ), "a name that always exists")
      const first = this.whole(h, bytes)
      this.need(this.s.stat(ROOT_INO, "/current", true, st), "stat")
      if (st.nlink !== 1) throw new Error(`nlink ${st.nlink}`)
      // The open file must not change when the name goes to another one.
      if (this.whole(h, bytes) !== first) throw new Error("the open file changed under its reader")
      this.s.close(h)
      if (first !== before) versions++
      before = first
      looks++
    }
    return { looks, versions, retries: this.s.retries }
  }
  whole(h: number, bytes: Uint8Array): number {
    const n = this.s.read(h, bytes, 0)
    const version = bytes[0]!
    if (n !== sizeOf(version)) throw new Error(`version ${version} has ${n} bytes`)
    for (let i = 0; i < n; i++) if (bytes[i] !== version) throw new Error(`byte ${i} of version ${version} is ${bytes[i]}`)
    return version
  }

  // In-place writes of whole records inside one page and across pages: a read sees one of them.
  overwrite(): Result {
    const h = this.need(this.open("/same", RDWR), "open")
    for (let i = 0; i < this.o.rounds; i++) this.need(this.s.write(h, new Uint8Array(10_000).fill(this.r(256)), 0), "write")
    this.s.close(h)
    return { written: this.o.rounds }
  }
  overwriteReader(): Result {
    const h = this.need(this.open("/same", OpenFlag.READ), "open")
    const bytes = new Uint8Array(10_000)
    let looks = 0
    const seen = new Set<number>()
    while (!this.over()) {
      if (this.s.read(h, bytes, 0) !== 10_000) throw new Error("short read")
      const words = new Int32Array(bytes.buffer)
      for (let i = 1; i < words.length; i++) if (words[i] !== words[0]) throw new Error(`torn read at ${i * 4}`)
      seen.add(bytes[0]!)
      looks++
    }
    return { looks, versions: seen.size, retries: this.s.retries }
  }

  unlinkOpen(): Result {
    const bytes = new Uint8Array(30_000)
    let refused = 0
    for (let i = 0; i < this.o.rounds; i++) {
      const path = `/short-${i % 7}`
      const h = this.open(path, CREATE | OpenFlag.EXCL)
      if (h < 0) {
        // Somebody else's file: whole, or gone by now.
        const other = this.open(path, OpenFlag.READ)
        if (other > 0) this.s.close(other)
        refused++
        continue
      }
      const mark = (i ^ this.o.me * 31) & 255
      this.need(this.s.write(h, new Uint8Array(20_000).fill(mark), 0), "write")
      this.need(this.s.unlink(ROOT_INO, path), "unlink")
      if (this.s.read(h, bytes, 0) !== 20_000) throw new Error("unlinked file lost bytes")
      for (let k = 0; k < 20_000; k += 97) if (bytes[k] !== mark) throw new Error("unlinked file has another file's bytes")
      this.need(this.s.write(h, new Uint8Array([1, 2, 3]), 20_000), "write after unlink")
      if (this.s.size(h) !== 20_003) throw new Error("size after unlink")
      this.s.close(h)
    }
    return { refused, done: this.o.rounds - refused }
  }

  // A counter that is only right when the lock keeps others out.
  locked(): Result {
    const h = this.need(this.open("/counter", RDWR), "open")
    const value = new Int32Array(1)
    const bytes = new Uint8Array(value.buffer)
    let waits = 0
    for (let i = 0; i < this.o.rounds; i++) {
      while (this.s.flock(h, LockKind.EXCLUSIVE) === -Errno.AGAIN) waits++
      this.s.read(h, bytes, 0)
      value[0]!++
      this.s.write(h, bytes, 0)
      this.need(this.s.flock(h, LockKind.UNLOCK), "unlock")
    }
    this.s.close(h)
    return { waits }
  }

  // Names that stay are listed once each while others come and go around them.
  churn(): Result {
    for (let i = 0; i < this.o.rounds; i++) {
      const path = `/dir/v-${this.o.me}-${this.r(40)}`
      const h = this.open(path, CREATE)
      if (h > 0) this.s.close(h)
      this.s.unlink(ROOT_INO, `/dir/v-${this.o.me}-${this.r(40)}`)
      if (i % 5 === 0) this.s.rename(ROOT_INO, path, ROOT_INO, `/dir/v-${this.o.me}-${this.r(40)}`)
    }
    return { done: this.o.rounds }
  }
  lister(): Result {
    let looks = 0
    let others = 0
    while (!this.over()) {
      const h = this.need(this.open("/dir", OpenFlag.READ | OpenFlag.DIRECTORY), "open dir")
      const seen = new Map<number, string>()
      let stay = 0
      let cookie = 0
      // Several short calls, as a program with a small buffer makes.
      for (let got = 1; got > 0; ) {
        got = 0
        this.s.readdir(h, cookie, (name, _ino, _type, next) => {
          if (seen.has(next)) throw new Error(`cookie ${next} twice`)
          seen.set(next, name)
          if (name.startsWith("stay-")) stay++
          else others++
          cookie = next
          return ++got < 17
        })
      }
      if (stay !== 100) throw new Error(`${stay} of 100 names that stay`)
      this.s.close(h)
      looks++
    }
    return { looks, others, retries: this.s.retries }
  }

  /** Every kind of call on a few names, for the kill test. Runs until it is stopped. */
  storm(): Result {
    const open: number[] = []
    const bytes = new Uint8Array(60_000).fill(this.o.me)
    const into = new Uint8Array(70_000)
    const st = newStat()
    const path = (): string => `/${"abcd"[this.r(4)]}/${["x", "y", "z", "a-rather-long-name-that-needs-an-overflow-slot"][this.r(4)]}${this.r(3)}`
    let i = 0
    for (; !this.over(); i++) {
      if (open.length > 6) this.s.close(open.shift()!)
      const h = open.length > 0 ? open[this.r(open.length)]! : 0
      switch (this.r(11)) {
        case 0: case 1: { const got = this.open(path(), CREATE); if (got > 0) open.push(got); break }
        case 2: case 3: if (h > 0) this.s.write(h, bytes.subarray(0, 1 + this.r(60_000)), this.r(100_000)); break
        case 4: this.s.unlink(ROOT_INO, path()); break
        case 5: case 6: this.s.rename(ROOT_INO, path(), ROOT_INO, path()); break
        case 7: if (h > 0) this.s.truncate(h, this.r(120_000)); break
        case 8: this.s.link(ROOT_INO, path(), ROOT_INO, path()); break
        case 9: if (h > 0) this.s.read(h, into, this.r(50_000)); break
        default: this.s.stat(ROOT_INO, path(), true, st); this.s.mkdir(ROOT_INO, path(), 0o755)
      }
    }
    return { calls: i }
  }

  /** Fill the stack, then call the store: a throw in the middle of a change must leave nothing behind. */
  overflow(): Result {
    let threw = 0
    let undone = 0
    const bytes = new Uint8Array(30_000).fill(7)
    const deep = (n: number, i: number): number => {
      let r = 0
      try {
        r = deep(n + 1, i)
      } catch {
        r = -1
      }
      // On the way back up there is a little more stack at each level.
      if (r >= 0) return r
      try {
        const h = this.open(`/deep-${i % 9}`, CREATE)
        this.s.write(h, bytes, i % 5000)
        this.s.close(h)
        this.s.rename(ROOT_INO, `/deep-${i % 9}`, ROOT_INO, `/deep-${(i * 5) % 9}`)
        return 1
      } catch (error) {
        threw++
        this.pending = true
        throw error
      }
    }
    for (let i = 0; i < this.o.rounds; i++) {
      let at: unknown
      try {
        deep(0, i)
      } catch (error) {
        at = error
      }
      void at
      if (this.s.lock.held()) undone += this.s.rollback() > 0 ? 1 : 0
    }
    return { threw, undone }
  }
  pending = false
}

export function sizeOf(version: number): number {
  return 100 + version * 131
}
/** Whole records from the start, each writer's in order. Throws at anything else. */
export function countRecords(words: Int32Array, bytes: number): number {
  if (bytes % 4 !== 0) throw new Error(`${bytes} bytes is half a record`)
  const next = new Map<number, number>()
  let records = 0
  for (let at = 0; at < words.length; records++) {
    const me = words[at]!
    const length = words[at + 2]!
    if (words[at + 1] !== (next.get(me) ?? 0)) throw new Error(`record ${words[at + 1]} of ${me} is out of order`)
    if (length < 3 || at + length > words.length) throw new Error(`record of ${me} is cut short`)
    for (let i = 3; i < length; i++) if (words[at + i] !== me) throw new Error(`record of ${me} has bytes of ${words[at + i]}`)
    next.set(me, words[at + 1]! + 1)
    at += length
  }
  return records
}

if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  addEventListener("message", async (event: MessageEvent<RaceOrder>) => {
    const order = event.data
    if (order.lock) await new Promise<void>((held) => void navigator.locks.request(order.lock!, () => (held(), new Promise(() => {}))))
    const racer = new Racer(order)
    postMessage({ ready: true })
    Atomics.wait(racer.gate, 0, 0)
    try {
      const started = performance.now()
      const result = (racer as unknown as Record<string, () => Result>)[order.role]!()
      postMessage({ result: { ...result, ms: Math.round(performance.now() - started), parks: racer.s.lock.parks } })
    } catch (error) {
      postMessage({ error: `${order.role}: ${(error as Error).stack ?? error}` })
    }
  })
}
