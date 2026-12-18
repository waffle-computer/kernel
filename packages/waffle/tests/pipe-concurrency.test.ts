import { afterEach, expect, test } from "bun:test"
import { initializeBootstrapClaim } from "../core/control/bootstrap-claim.ts"
import { EPOCH_CONTENDED, EPOCH_NEEDS_SWEEP, EPOCH_WRITING, Section } from "../proc/pipe/ring.js"
import {
  PipeController,
  PipeErrno,
  PipeState,
  attachPipeEndpoint,
  type PipeEndpoint,
} from "../proc/pipes.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"
import { workerMessage } from "./fixtures/worker-message.js"

const controllers: PipeController[] = []
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

function fixture() {
  const pipe = new PipeController({ relay: "manual", capacity: 4096 })
  controllers.push(pipe)
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  const state = new PipeState(writer.handle())
  const ring = state.writers[writer.slot]!
  return { pipe, reader, writer, state, ring }
}

function tracked(endpoint: PipeEndpoint) {
  const claim = new Int32Array(new SharedArrayBuffer(4))
  initializeBootstrapClaim(claim)
  return { ...endpoint.handle(), bootstrapClaim: claim.buffer }
}

test("a sibling terminated without an exit observer keeps the producer quarantined", async () => {
  const { writer, ring } = fixture()
  const remote = new Worker(new URL("./fixtures/pipe-reuse-worker.ts", import.meta.url))
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const other = attachPipeEndpoint(tracked(writer))
  try {
    const ready = workerMessage(remote)
    remote.postMessage({
      operation: "hold",
      point: "write.reserved",
      handle: tracked(writer),
      gate,
    })
    expect(await ready).toBe("paused")
    await remote.terminate()
    const held = Atomics.load(ring.epoch, 0)
    expect(held & BigInt(EPOCH_WRITING)).not.toBe(0n)
    expect(held >> 32n).not.toBe(0n)
    expect(other.tryWrite([Uint8Array.of(9)])).toBe(-PipeErrno.AGAIN)
    expect(other.readiness().writable).toBe(false)
    expect(Atomics.load(ring.epoch, 0)).toBe(held | BigInt(EPOCH_CONTENDED))
  } finally {
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    await remote.terminate()
  }
})

function mappedWriter(pipe: PipeController, writer: PipeEndpoint) {
  const shared = new SharedPipe(pipe.sharedHandle(), {
    bootstrapClaim: tracked(writer).bootstrapClaim,
  })
  return shared.view({
    pipeId: shared.id,
    pid: writer.pid,
    mode: writer.mode,
    slot: writer.slot,
    incarnation: writer.incarnation,
  })
}

for (const mapped of [false, true]) {
  test(`a tracked writer waits for another image's last section (mapped=${mapped})`, () => {
    const { writer, ring, pipe } = fixture()
    const other = mapped ? mappedWriter(pipe, writer) : attachPipeEndpoint(tracked(writer))
    const image = new PipeState(tracked(writer)).reservationOwner
    const first = ring.enterCurrent(image)
    const second = ring.enterCurrent(image)
    expect(first.mode).toBe(Section.OWNER)
    expect(other.tryWrite([Uint8Array.of(1)])).toBe(-PipeErrno.AGAIN)
    const before = Atomics.load(writer.notification, 0)
    ring.leave(second.mode)
    expect(Atomics.load(writer.notification, 0)).toBe(before)
    ring.leave(first.mode)
    expect(Atomics.load(writer.notification, 0)).not.toBe(before)
    expect(other.tryWrite([Uint8Array.of(2)])).toBe(1)
  })
}

test("a stopped non-writer cannot release an untracked producer or its waiters", () => {
  const { pipe, writer, ring } = fixture()
  const realm = new PipeRealm()
  const host = realm.adopt(writer)
  const image = new PipeState(tracked(writer)).reservationOwner
  ring.enterCurrent(image)
  realm.pause("write.reserved", () => {
    expect(writer.readiness().writable).toBe(false)
    expect(pipe.acknowledgeWorkerStopped(image)).toBe(true)
    const expected = BigInt(EPOCH_NEEDS_SWEEP) | BigInt(EPOCH_WRITING | EPOCH_CONTENDED | 1)
    expect(Atomics.load(ring.epoch, 0)).toBe(expected)
    expect(writer.tryWrite([Uint8Array.of(9)])).toBe(-PipeErrno.AGAIN)
  })
  expect(host.tryWrite([Uint8Array.of(8)])).toBe(1)
  expect(realm.settled).toBe(true)
  expect(Atomics.load(ring.epoch, 0)).toBe(BigInt(EPOCH_NEEDS_SWEEP))
})

for (const pollFirst of [true, false]) {
  test(`a failed 4 KiB write wakes the ${pollFirst ? "poller" : "10-byte writer"} that first marked contention`, async () => {
    const { writer, ring } = fixture()
    // Room for the 10-byte retry, but not for the failed write.
    expect(writer.tryWrite([new Uint8Array(4085)])).toBe(4085)
    const realm = new PipeRealm()
    const remote = realm.pipes.attachPipeEndpoint(tracked(writer))
    const small = attachPipeEndpoint(tracked(writer))
    const bytes = new Uint8Array(10)
    /** A poll, then the wait until something changes the pipe. */
    const pollAndWait = () => {
      const observed = Atomics.load(writer.notification, 0)
      expect(writer.readiness().writable).toBe(false)
      return Promise.resolve(Atomics.waitAsync(writer.notification, 0, observed).value)
    }
    let poll: Promise<string> | undefined
    let retry: Promise<number> | undefined
    const cas = realm.atomics.compareExchange
    // Pause immediately after taking WRITING, before the producer discovers the short space.
    realm.atomics.compareExchange = ((
      view: BigInt64Array,
      index: number,
      old: bigint,
      next: bigint,
    ) => {
      const previous = cas(view, index, old, next)
      if (
        view.byteOffset !== ring.epoch.byteOffset ||
        previous !== old ||
        !(next & BigInt(EPOCH_WRITING))
      )
        return previous
      if (pollFirst) {
        poll = pollAndWait()
        expect(Atomics.load(ring.epoch, 0) & BigInt(EPOCH_CONTENDED)).not.toBe(0n)
      }
      const observed = Atomics.load(writer.notification, 0)
      expect(small.tryWrite([bytes])).toBe(-PipeErrno.AGAIN)
      expect(Atomics.load(ring.epoch, 0) & BigInt(EPOCH_CONTENDED)).not.toBe(0n)
      const wait = Atomics.waitAsync(writer.notification, 0, observed)
      expect(wait.async).toBe(true)
      retry = Promise.resolve(wait.value).then(() => small.tryWrite([bytes]))
      if (!pollFirst) poll = pollAndWait()
      return previous
    }) as typeof cas
    expect(remote.tryWrite([new Uint8Array(4096)])).toBe(-PipeErrno.AGAIN)
    expect(poll).toBeDefined()
    expect(retry).toBeDefined()
    expect(await retry).toBe(10)
    expect(await poll).toBe("ok")
    expect(Atomics.load(ring.epoch, 0)).toBe(0n)
  })
}

test("competing readers cannot use a stale pin to skip another writer's ticket", () => {
  const { pipe, reader, writer, state } = fixture()
  const producer = new PipeRealm()
  const first = producer.pipes.attachPipeEndpoint(tracked(writer))
  const second = attachPipeEndpoint(tracked(writer))
  const middle = pipe.retain(3, "write")
  const input = [11, 22, 33].map((value) => new Uint8Array(1024).fill(value))
  producer.pause("write.reserved", () => {
    expect(second.tryWrite([input[2]!])).toBe(-PipeErrno.AGAIN)
    expect(middle.tryWrite([input[1]!])).toBe(1024)
  })
  expect(first.tryWrite([input[0]!])).toBe(1024)
  expect(producer.settled).toBe(true)
  expect(second.tryWrite([input[2]!])).toBe(1024)
  const selected = state.sources.pin(false)!
  const output = new Uint8Array(1024)
  expect(reader.tryRead([output])).toBe(1024)
  expect(output).toEqual(input[0]!)
  expect(state.sources.takeFrom(selected, [output], 1024, false)).toBe(-PipeErrno.AGAIN)
  expect(output).toEqual(input[0]!)
  expect(reader.tryRead([output])).toBe(1024)
  expect(output).toEqual(input[1]!)
  expect(reader.tryRead([output])).toBe(1024)
  expect(output).toEqual(input[2]!)
})

test("a proven stop finishes a last close, then waits for an unrelated section to leave", () => {
  const { ring, writer, pipe, reader } = fixture()
  const image = new PipeState(tracked(writer)).reservationOwner
  ring.enterCurrent(image)
  const other = ring.enterCurrent()
  Atomics.store(ring.refs, 0, 0)
  expect(pipe.acknowledgeWorkerStopped(image)).toBe(true)
  expect(reader.tryRead([new Uint8Array(1)])).toBe(0)
  expect(ring.incarnation).toBe(writer.incarnation)
  const before = Atomics.load(writer.notification, 0)
  ring.leave(other.mode)
  expect(Atomics.load(writer.notification, 0)).not.toBe(before)
  pipe.pumpRelay()
  expect(ring.incarnation).toBe(writer.incarnation + 1)
})

test("a writer retries when its contention CAS races the owner's last leave", () => {
  const { ring, writer } = fixture()
  const image = new PipeState(tracked(writer)).reservationOwner
  const owner = ring.enterCurrent(image)
  const realm = new PipeRealm()
  const other = realm.pipes.attachPipeEndpoint(tracked(writer))
  const cas = realm.atomics.compareExchange
  let released = false
  realm.atomics.compareExchange = ((
    view: BigInt64Array,
    index: number,
    old: bigint,
    next: bigint,
  ) => {
    if (view.byteOffset === ring.epoch.byteOffset && next & BigInt(EPOCH_CONTENDED) && !released) {
      released = true
      ring.leave(owner.mode)
    }
    return cas(view, index, old, next)
  }) as typeof cas
  expect(other.tryWrite([Uint8Array.of(7)])).toBe(1)
  expect(released).toBe(true)
})

test("two same-PID producers and two direct consumers transfer every record intact once", async () => {
  const { pipe, reader, writer } = fixture()
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const participants = [writer, writer, reader, reader]
  const rounds = 512
  const workers: Worker[] = []
  try {
    const ready = participants.map((endpoint, index) => {
      const child = new Worker(new URL("./fixtures/pipe-concurrent-worker.ts", import.meta.url))
      workers.push(child)
      const started = workerMessage(child)
      child.postMessage({ handle: tracked(endpoint), gate, first: index * rounds, rounds })
      return started
    })
    expect(await Promise.all(ready)).toEqual(participants.map(() => "ready"))
    const finished = Promise.all(workers.map((child) => workerMessage(child)))
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    const received = (await finished).flatMap((result) => {
      if (!Array.isArray(result)) throw new Error("missing pipe records")
      return result as number[]
    })
    received.sort((a, b) => a - b)
    expect(received).toEqual(Array.from({ length: 2 * rounds }, (_, i) => i))
    expect(pipe.mode).toBe("direct")
    expect(reader.readiness().nbytes).toBe(0)
  } finally {
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    pipe.dispose()
    await Promise.all(workers.map((child) => child.terminate()))
  }
}, 15000)
