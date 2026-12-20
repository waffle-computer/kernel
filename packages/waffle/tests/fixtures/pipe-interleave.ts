import * as production from "../../proc/pipes.js"
import { OWNERS_OFFSET } from "../../proc/pipe/registry.js"
import { RING_HEADER } from "../../proc/pipe/ring.js"
import { isolatedPipes } from "./pipes-intrinsics.ts"

/** Every named pipe step boundary, in the order an operation reaches them. */
export const PIPE_PAUSE_POINTS = [
  "write.loaded",
  "write.record",
  "map.loaded",
  "pool.admitted",
  "write.reserved",
  "write.copied",
  "write.failed",
  "read.loaded",
  "read.copied",
  "read.committed",
  "release.page",
  "sweep.cursors",
  "sweep.entry",
  "sweep.retag",
  "scavenge.ring",
  "renew.allocated",
  "renew.swapped",
  "cell.charged",
  "cell.recycled",
  "reclaim.advanced",
  "reclaim.bound",
  "pool.given",
] as const
export type PipePausePoint = (typeof PIPE_PAUSE_POINTS)[number]
type Pipes = typeof import("./pipes-isolated-entry.ts")
type Endpoint = ReturnType<InstanceType<Pipes["PipeController"]>["retain"]>

interface Pause {
  point: PipePausePoint
  /** Fire on this hit of the point, counting from when the pause was armed (1 = first). */
  hit: number
  seen: number
  run: () => void
}

/** One instance of the pipe module graph, standing in for one Worker or the page. Pipe code
 * keeps per-realm scratch, so a party that runs while another is paused must live in its own
 * realm, as it would in production. `pause` runs a callback when this realm reaches a named
 * point; the callback usually drives the other realm, which runs to completion before the
 * paused party resumes. Each pause fires once. */
export class PipeRealm {
  readonly pipes: Pipes
  readonly atomics: typeof Atomics
  /** Hits per point over this realm's life, for coverage reports. */
  readonly hits = new Map<string, number>()
  private readonly pauses: Pause[] = []
  private readonly observers = new Map<string, () => void>()
  private running = false
  constructor() {
    const isolated = isolatedPipes()
    this.pipes = isolated.pipes as unknown as Pipes
    this.atomics = isolated.atomics
    isolated.hooks.pipePause = (point) => this.reached(point)
  }
  pause(point: PipePausePoint, run: () => void, hit = 1): void {
    this.pauses.push({ point, hit, seen: 0, run })
  }
  /** Run `see` on every hit of a point, even inside another pause; it must not drive pipes. */
  observe(point: PipePausePoint, see: () => void): void {
    this.observers.set(point, see)
  }
  /** Whether every armed pause has fired. */
  get settled(): boolean {
    return this.pauses.length === 0
  }
  clear(): void {
    this.pauses.length = 0
  }
  /** Re-home an endpoint in this realm, as a structured-cloned handle sent to a Worker would. */
  adopt(endpoint: Endpoint): Endpoint {
    return this.pipes.attachPipeEndpoint(structuredClone(endpoint.handle()))
  }
  private reached(point: string): void {
    this.hits.set(point, (this.hits.get(point) ?? 0) + 1)
    this.observers.get(point)?.()
    if (this.running) return
    let index = -1
    for (const [at, pause] of this.pauses.entries()) {
      if (pause.point !== point) continue
      pause.seen++
      if (index < 0 && pause.seen === pause.hit) index = at
    }
    if (index < 0) return
    const [pause] = this.pauses.splice(index, 1)
    this.running = true
    try {
      pause!.run()
    } finally {
      this.running = false
    }
  }
}

const ATOMICS = ["load", "store", "add", "compareExchange", "or", "and"] as const
/** Run `step` in `realm`, calling `at(n)` before its n-th atomic operation. `at` has to act in
 * other realms. */
export function eachStep<T>(realm: PipeRealm, at: (n: number) => void, step: () => T): T {
  const atomics = realm.atomics as unknown as Record<string, (...args: unknown[]) => unknown>
  const saved = ATOMICS.map((name) => [name, atomics[name]!] as const)
  let count = 0
  for (const [name, original] of saved)
    atomics[name] = (...args) => {
      at(++count)
      return original(...args)
    }
  try {
    return step()
  } finally {
    for (const [name, original] of saved) atomics[name] = original
  }
}

const RECORD_MASK = (1 << 29) - 1
const LOW = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 0 : 1
function halves(value: bigint): [number, number] {
  const words = new Uint32Array(new BigInt64Array([value]).buffer)
  return [words[LOW]!, words[1 - LOW]!]
}
interface Kind {
  name: string
  entries: (ring: number) => BigInt64Array
  unit: number
  span: number
  bits: number
  pool: production.PoolLayout
  position: (cursor: bigint) => number
}
/** Check a quiescent pipe (nobody paused mid-operation) against the page
 * invariant: every mapped page touches its ring's unread window, except the partly used page
 * at a writer ring's own position; each page has one owner; the pools' counts and bitmaps
 * match the pages the tables reference. Returns one line per violation. */
export function auditPipePages(handle: production.PipeEndpointHandle): string[] {
  const layout = production.pipeLayoutOf(handle)
  const { buffer, maxWriters, capacity } = handle
  const problems: string[] = []
  const ring = (index: number) =>
    production.pipeRingOffset({ ...handle, mode: "write", slot: index })
  const kinds: Kind[] = [
    {
      name: "byte",
      entries: (index) => new BigInt64Array(buffer, ring(index) + RING_HEADER, layout.pages),
      unit: layout.pageBytes,
      span: capacity,
      bits: 32,
      pool: layout.bytePool,
      position: (cursor) => halves(cursor)[0],
    },
    {
      name: "record",
      entries: (index) =>
        new BigInt64Array(buffer, ring(index) + RING_HEADER + 8 * layout.pages, layout.recordPages),
      unit: layout.recordPage,
      span: layout.recordPage * layout.recordPages,
      bits: 29,
      pool: layout.recordPool,
      position: (cursor) => (halves(cursor)[1] >>> 2) & RECORD_MASK,
    },
  ]
  for (const kind of kinds) {
    const audit = new KindAudit(kind, problems)
    for (let index = 0; index < maxWriters; index++) {
      const cursor = (at: number) => ringCursor(handle, ring(index), at)
      audit.ring(index, kind.position(cursor(16)), kind.position(cursor(8)))
    }
    const used = new Int32Array(buffer, kind.pool.control, 1)[0]!
    const bits = new Int32Array(buffer, kind.pool.control + 4, Math.ceil(kind.pool.shared / 32))
    // Each shared page is mapped exactly when its own bit is set, and the count agrees.
    let mapped = 0
    for (let id = 0; id < kind.pool.shared; id++) {
      const set = ((bits[id >>> 5]! >>> (id & 31)) & 1) === 1
      const owned = audit.owns(id)
      if (owned) mapped++
      if (set !== owned)
        problems.push(
          `${kind.name} page ${id} is ${owned ? "mapped" : "unmapped"} but its bit is ${set ? "set" : "clear"}`,
        )
    }
    if (used !== mapped) problems.push(`${kind.name} pool counts ${used} used, ${mapped} mapped`)
  }
  return problems
}
/** A ring's cursor at header offset 8 (published) or 16 (consumed): its local copy, or the
 * registry cell its mapping word (offset 24 or 28) names. */
function ringCursor(handle: production.PipeEndpointHandle, ring: number, at: number): bigint {
  const local = new BigInt64Array(handle.buffer, ring + at, 1)[0]!
  const registry = handle.registry
  const word = new Int32Array(handle.buffer, ring + 24 + (at === 8 ? 0 : 4), 1)[0]!
  if (word <= 0) return local
  const cells = OWNERS_OFFSET + registry.processCapacity * 8
  return new BigInt64Array(registry.buffer, cells + ((word - 1) & 0xffff) * 16 + 8, 1)[0]!
}
/** One page kind's audit across every ring of a pipe. */
class KindAudit {
  private readonly owners = new Map<number, number>()
  private readonly laps: number
  constructor(
    private readonly kind: Kind,
    private readonly problems: string[],
  ) {
    this.laps = 2 ** (kind.bits - Math.log2(kind.span))
  }
  private wrap(value: number): number {
    return this.kind.bits === 32 ? value >>> 0 : value & RECORD_MASK
  }
  private lap(position: number): number {
    return Math.floor(position / this.kind.span) % this.laps
  }
  owns(id: number): boolean {
    return this.owners.has(id)
  }
  ring(index: number, consumed: number, published: number): void {
    const entries = this.kind.entries(index)
    for (let page = 0; page < entries.length; page++) {
      const [lowWord, tag] = halves(Atomics.load(entries, page))
      const id = lowWord & 0xffff
      if (!id) continue
      const where = `ring ${index} ${this.kind.name} page ${page} (id ${id - 1}, lap ${tag})`
      this.own(where, id - 1, index)
      const problem = this.place({ page, pages: entries.length, tag, consumed, published })
      if (problem) this.problems.push(`${where} ${problem}`)
    }
  }
  private own(where: string, id: number, index: number): void {
    if (this.owners.has(id))
      this.problems.push(`${where} also mapped by ring ${this.owners.get(id)}`)
    this.owners.set(id, index)
    const reserved = id - this.kind.pool.shared
    if (reserved >= 0 && reserved >> 1 !== index)
      this.problems.push(`${where} is another slot's reserved page`)
  }
  /** Why this entry may not be mapped where it is, or undefined if it may. */
  private place(entry: {
    page: number
    pages: number
    tag: number
    consumed: number
    published: number
  }): string | undefined {
    const { page, pages, tag, consumed, published } = entry
    const unit = this.kind.unit
    const base = this.wrap(consumed - (consumed % unit))
    const window = consumed === published ? 0 : this.wrap(published - base)
    const offset = ((page - Math.floor(base / unit)) & (pages - 1)) * unit
    const expected = this.lap(this.wrap(base + offset))
    if (offset < window) {
      const next = (expected + 1) % this.laps
      if (tag === expected || (tag === next && offset + this.kind.span < window)) return undefined
      return `holds unread data under lap ${expected}`
    }
    const idle =
      published % unit !== 0 &&
      page === Math.floor(published / unit) % pages &&
      tag === this.lap(published)
    return idle ? undefined : "lies outside the unread window"
  }
}

interface ReadResult {
  bytes: Uint8Array
  committed: boolean
  count: number
}

/** Tracks every writer's stream. Each byte names its writer (top two bits) and that writer's
 * byte counter (low six), so `take` proves a read holds each writer's bytes in order, and
 * `pending` counts committed bytes nobody has read. */
export class PipeStreams {
  private current?: ReadResult
  private readonly commits: ReadResult[] = []

  /** A competing read may return before a paused reader that committed first.
   * All records of one call are consecutive, so its first CAS orders its whole result. */
  committed(): void {
    if (!this.current || this.current.committed) return
    this.current.committed = true
    this.commits.push(this.current)
  }

  readonly written = [0, 0, 0, 0]
  readonly read = [0, 0, 0, 0]
  /** Write `length` bytes as `writer`; a missing endpoint counts as closed (EBADF). */
  write(endpoint: Endpoint | undefined, writer: number, length: number): number {
    if (!endpoint) return -8
    const bytes = new Uint8Array(length)
    for (let index = 0; index < length; index++)
      bytes[index] = (writer << 6) | ((this.written[writer]! + index) & 63)
    const count = endpoint.tryWrite([bytes])
    if (count > 0) this.written[writer]! += count
    return count
  }
  take(endpoint: Endpoint | undefined, length: number): number {
    if (!endpoint) return -8
    const outer = this.current
    const bytes = new Uint8Array(length)
    const call = { bytes, committed: false, count: 0 }
    this.current = call
    const count = endpoint.tryRead([bytes])
    this.current = outer
    if (call.committed !== count > 0) throw new Error("read count disagrees with commit")
    call.count = count
    if (!outer) this.checkReads()
    return count
  }
  private checkReads(): void {
    for (const { bytes, count } of this.commits) this.check(bytes.subarray(0, count))
    this.commits.length = 0
  }
  private check(bytes: Uint8Array): void {
    for (const byte of bytes) {
      const writer = byte >> 6
      const expected = (writer << 6) | (this.read[writer]! & 63)
      if (byte !== expected)
        throw new Error(`writer ${writer} byte ${this.read[writer]!} is ${byte}`)
      this.read[writer]!++
    }
  }
  get pending(): number {
    return this.written.reduce((total, count, writer) => total + count - this.read[writer]!, 0)
  }
}

/** A realm with no pause hooks: the production module itself. */
export const plainRealm = {
  pipes: production,
  adopt(endpoint: Endpoint): Endpoint {
    return production.attachPipeEndpoint(structuredClone(endpoint.handle()))
  },
}
