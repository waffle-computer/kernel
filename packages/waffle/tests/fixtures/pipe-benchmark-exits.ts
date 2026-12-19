import { PipeDirection } from "../../core/slot-kind.js"
import { CELL_TAG_SHIFT } from "../../proc/pipe/registry.js"
import * as production from "../../proc/pipes.js"
import { median } from "./pipe-benchmark-setup.js"
import { isolatedPipes } from "./pipes-intrinsics.js"

type Pipes = Pick<typeof production, "PipeController" | "PipePublicationRegistry">
const READER = 1
const WRITER = 2
const FIRST_EXIT = 3
const LAST_TAG = 0x7ffe
const CONSUMED_MAPPING = 28

function openRing(pipes: Pipes, registry: production.PipePublicationRegistry) {
  const pipe = new pipes.PipeController({
    registry,
    maxWriters: 1,
    maxReaders: 1,
    capacity: 4096,
    relay: "manual",
  })
  const reader = pipe.retain(READER, PipeDirection.READ)
  const writer = pipe.retain(WRITER, PipeDirection.WRITE)
  const input = new Uint8Array(64)
  const output = new Uint8Array(input.length)
  function write(sequence: number) {
    input[0] = sequence
    if (writer.tryWrite([input]) !== input.length) throw new Error("short write before exit")
  }
  function read() {
    if (reader.tryRead([output]) !== input.length || output[0] !== input[0])
      throw new Error("lost data after unrelated exit")
  }
  return { pipe, writer, write, read }
}

type Ring = ReturnType<typeof openRing>

/** Replay separately with the test realm's atomics so observing the swaps cannot slow a sample.
 * Each displaced last-tag cell retires immediately here. No other agent holds a reference. */
function watchRenewals(atomics: typeof Atomics, rings: readonly Ring[]) {
  const words = new Map<ArrayBufferLike, number>()
  for (const { writer } of rings) {
    const handle = writer.handle()
    const offset = production.pipeRingOffset(handle) + CONSUMED_MAPPING
    if (Atomics.load(new Int32Array(handle.buffer, offset, 1), 0) <= 0)
      throw new Error("expected a registry-backed consumption cursor")
    words.set(handle.buffer, offset)
  }
  const counts = { renewals: 0, retries: 0, retiredTags: 0 }
  const swap = atomics.compareExchange
  atomics.compareExchange = ((view: Int32Array, index: number, old: number, next: number) => {
    const seen = swap(view, index, old, next)
    if (words.get(view.buffer) !== view.byteOffset + index * view.BYTES_PER_ELEMENT) return seen
    if (seen !== old) counts.retries++
    else {
      counts.renewals++
      if ((old - 1) >>> CELL_TAG_SHIFT === LAST_TAG) counts.retiredTags++
    }
    return seen
  }) as typeof swap
  return counts
}

/** Idle rings hold queued bytes through the whole batch. Active rings drain after each exit.
 * Registration and writing are outside both timed sections. */
function exercise(
  rings: readonly Ring[],
  registry: production.PipePublicationRegistry,
  exits: number,
  active: boolean,
) {
  const scans: number[] = []
  const reads: number[] = []
  for (let i = 0; i < exits; ++i) {
    const pid = FIRST_EXIT + i
    registry.registerProcess(pid)
    if (active || i === 0) for (const ring of rings) ring.write(i)
    const start = performance.now()
    registry.revoke(pid)
    registry.collectProcess(pid)
    const scanned = performance.now()
    scans.push((scanned - start) * 1000)
    if (!active && i + 1 < exits) continue
    const from = performance.now()
    for (const ring of rings) ring.read()
    reads.push(((performance.now() - from) * 1e6) / rings.length)
  }
  return { scanMicrosPerExit: median(scans), firstReadNsPerRing: median(reads) }
}

function exitBatch(count: number, exits: number, active: boolean, audit = false) {
  const realm = audit ? isolatedPipes() : undefined
  const pipes = realm?.pipes ?? production
  const registry = new pipes.PipePublicationRegistry()
  registry.registerProcess(READER)
  registry.registerProcess(WRITER)
  const rings: Ring[] = []
  try {
    for (let i = 0; i < count; i++) rings.push(openRing(pipes, registry))
    for (const ring of rings) {
      ring.write(1)
      ring.read()
    }
    const counters = realm && watchRenewals(realm.atomics, rings)
    const times = exercise(rings, registry, exits, active)
    return { times, counters: counters && { ...counters } }
  } finally {
    for (const ring of rings) ring.pipe.dispose()
  }
}

// An idle batch has only one drain. Repeat the whole batch on fresh pipes
// to sample that drain independently, and audit one batch outside the timings.
export function unrelatedExits(exits: number, runs: number) {
  const rows = []
  for (const rings of [1, 64, 512]) {
    for (const active of [false, true]) {
      const samples = Array.from({ length: runs }, () => exitBatch(rings, exits, active).times)
      const times = {
        scanMicrosPerExit: median(samples.map((s) => s.scanMicrosPerExit)),
        firstReadNsPerRing: median(samples.map((s) => s.firstReadNsPerRing)),
      }
      const { counters } = exitBatch(rings, exits, active, true)
      if (!counters) throw new Error("missing exit audit")
      const renewalsPerExit = counters.renewals / exits
      rows.push({ rings, exits, active, ...times, ...counters, renewalsPerExit })
    }
  }
  return rows
}
