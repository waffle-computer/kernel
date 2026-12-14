import { expect, test } from "bun:test"
import { initializeBootstrapClaim } from "../core/control/bootstrap-claim.ts"
import { EPOCH_NEEDS_SWEEP, EPOCH_WRITING, RING_EPOCH_AT } from "../proc/pipe/ring.js"
import {
  PipeController,
  PipeErrno,
  PipePublicationRegistry,
  attachPipeEndpoint,
  pipeRingOffset,
  pipeSharedPagesInUse,
  type PipeEndpoint,
} from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { killPipeWorker } from "./fixtures/pipe-stop.js"

const none = { bytes: 0, records: 0 }
function epoch(endpoint: PipeEndpoint): bigint {
  const handle = endpoint.handle()
  return Atomics.load(
    new BigInt64Array(handle.buffer, pipeRingOffset(handle) + RING_EPOCH_AT, 1),
    0,
  )
}
function sibling(writer: PipeEndpoint) {
  const claim = new Int32Array(new SharedArrayBuffer(4))
  initializeBootstrapClaim(claim)
  return attachPipeEndpoint({ ...writer.handle(), bootstrapClaim: claim.buffer })
}
async function waitForSweep(reader: PipeEndpoint) {
  for (;;) {
    const observed = Atomics.load(reader.notification, 0)
    if (!pipeSharedPagesInUse(reader.handle()).bytes) return
    await Atomics.waitAsync(reader.notification, 0, observed).value
  }
}

for (const relay of [false, true]) {
  for (const exitFirst of [false, true]) {
    test(`${relay ? "relay" : "direct"} pipe sweeps when exit proof comes ${exitFirst ? "before" : "after"} registry revocation`, async () => {
      const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
      for (const pid of [1, 2, 3, 4]) registry.registerProcess(pid)
      const pipe = new PipeController({ registry, maxWriters: 1, relay: "manual" })
      const reader = pipe.retain(1, "read")
      const writer = pipe.retain(2, "write")
      if (relay) pipe.retain(3, "read")
      const pipes = new WorkerPipeBroker()
      pipes.attach(reader.handle())
      try {
        expect(pipe.mode).toBe(relay ? "relay" : "direct")
        await killPipeWorker(pipes, writer, (imageId) => {
          expect(Number(epoch(writer) & BigInt(EPOCH_WRITING))).toBe(EPOCH_WRITING)
          expect(pipe.acknowledgeWorkerStopped(imageId + 1)).toBe(false)
          if (!exitFirst) registry.revoke(writer.pid)
          expect(() => pipe.retain(4, "write")).toThrow("busy")
          expect(pipeSharedPagesInUse(reader.handle()).bytes).toBeGreaterThan(0)
        })
        if (exitFirst) {
          expect(epoch(writer)).toBe(BigInt(EPOCH_NEEDS_SWEEP))
          expect(pipeSharedPagesInUse(reader.handle()).bytes).toBeGreaterThan(0)
          registry.revoke(writer.pid)
        }
        await waitForSweep(reader)
        expect(pipeSharedPagesInUse(reader.handle())).toEqual(none)
        expect(reader.tryRead([new Uint8Array(1)])).toBe(0)
        expect(pipe.retain(4, "write").slot).toBe(writer.slot)
      } finally {
        pipes.dispose()
        pipe.dispose()
      }
    }, 15000)
  }
}

test("a live sibling can write with a pending sweep and stale proof cannot clear its successor", async () => {
  const pipe = new PipeController({ maxWriters: 1, relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  const other = sibling(writer)
  const pipes = new WorkerPipeBroker({ relay: "manual" })
  pipes.attach(reader.handle())
  const bytes = Uint8Array.of(10, 11, 12)
  const out = new Uint8Array(bytes.length)
  try {
    const dead = await killPipeWorker(pipes, writer, () => {
      expect(other.tryWrite([bytes])).toBe(-PipeErrno.AGAIN)
      expect(other.readiness().writable).toBe(false)
    })
    expect(epoch(writer)).toBe(BigInt(EPOCH_NEEDS_SWEEP))
    expect(other.tryWrite([bytes])).toBe(bytes.length)
    expect(reader.tryRead([out])).toBe(out.length)
    expect(out).toEqual(bytes)
    pipe.revoke(writer.pid)
    const replacement = pipe.retain(3, "write")
    expect(replacement.incarnation).toBeGreaterThan(writer.incarnation)
    await killPipeWorker(pipes, replacement, () => {
      const active = epoch(replacement)
      expect(pipe.acknowledgeWorkerStopped(dead)).toBe(false)
      expect(epoch(replacement)).toBe(active)
      expect(replacement.tryWrite([bytes])).toBe(-PipeErrno.AGAIN)
      pipe.revoke(replacement.pid)
    })
    expect(pipeSharedPagesInUse(reader.handle())).toEqual(none)
  } finally {
    pipes.dispose()
    pipe.dispose()
  }
}, 15000)

test("twenty proven writer deaths return all sixteen default slots and their mapped pages", async () => {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const pipes = new WorkerPipeBroker({ relay: "manual" })
  pipes.attach(reader.handle())
  try {
    for (let pid = 2; pid < 22; pid++) {
      const writer = pipe.retain(pid, "write")
      await killPipeWorker(pipes, writer, () => {
        expect(pipeSharedPagesInUse(reader.handle()).bytes).toBeGreaterThan(0)
        pipe.revoke(pid)
      })
      expect(pipeSharedPagesInUse(reader.handle())).toEqual(none)
    }
    const live = Array.from({ length: 16 }, (_, i) => pipe.retain(i + 22, "write"))
    expect(new Set(live.map((writer) => writer.slot)).size).toBe(16)
    expect(pipeSharedPagesInUse(reader.handle())).toEqual(none)
  } finally {
    pipes.dispose()
    pipe.dispose()
  }
}, 30000)

test("sweeping a borrowed record page preserves the committed prefix", async () => {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  const pipes = new WorkerPipeBroker({ relay: "manual" })
  pipes.attach(reader.handle())
  try {
    // Fill the two private record pages. The interrupted write borrows the third.
    for (let i = 0; i < 128; i++) expect(writer.tryWrite([Uint8Array.of(i)])).toBe(1)
    await killPipeWorker(pipes, writer, () => {
      expect(pipeSharedPagesInUse(reader.handle()).records).toBe(1)
      pipe.revoke(writer.pid)
    })
    expect(pipeSharedPagesInUse(reader.handle())).toEqual(none)
    const out = new Uint8Array(1)
    for (let i = 0; i < 128; i++) {
      expect(reader.tryRead([out])).toBe(1)
      expect(out[0]).toBe(i)
    }
    expect(reader.tryRead([out])).toBe(0)
  } finally {
    pipes.dispose()
    pipe.dispose()
  }
}, 15000)
