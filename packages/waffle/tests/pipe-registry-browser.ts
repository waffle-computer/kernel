import { startWorkerLifetime } from "../core/worker-exit-lock.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { killPipeWorker, type HeldPipeRequest } from "./fixtures/pipe-stop.js"
import {
  PipeController,
  PipeState,
  pipeSharedPagesInUse,
  PipeErrno,
  PipePublicationRegistry,
  attachPipeEndpoint,
  attachPipePublicationRegistry,
} from "../proc/pipes.js"

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message)
}

/** Registry cells on a real engine: a growable registry and a clone made before it grew
 * (length-tracking views over a growable SharedArrayBuffer), 500 pipes reusing 16 cells, a
 * held cell nobody reuses, and endpoints retained across retirement. */
export function browserPipeRegistryReuse(): void {
  const registry = new PipePublicationRegistry({
    processCapacity: 2,
    cellsPerProcess: 1,
    maxCells: 16,
  })
  registry.registerProcess(1)
  registry.registerProcess(2)
  const initial = registry.handle().buffer.byteLength
  const clone = attachPipePublicationRegistry(structuredClone(registry.handle()))
  const held = registry.allocate(1)
  const heldCursor = clone.canonical(held)
  Atomics.store(heldCursor, 0, 0x1234n)
  for (let index = 0; index < 500; index++) {
    const pipe = new PipeController({
      registry: index % 2 ? registry : clone,
      capacity: 8,
      maxWriters: 1,
      maxReaders: 1,
      relay: "manual",
    })
    const reader = pipe.retain(1, "read"),
      writer = pipe.retain(2, "write")
    const stale = attachPipeEndpoint(structuredClone(reader.handle()))
    const output = new Uint8Array(1)
    check(writer.tryWrite([new Uint8Array([index & 0xff])]) === 1, `pipe ${index} write`)
    check(stale.tryRead([output]) === 1 && output[0] === (index & 0xff), `pipe ${index} read`)
    reader.close()
    writer.close()
    check(pipe.closed, `pipe ${index} retired`)
    check(stale.tryRead([output]) === -PipeErrno.BADF, `pipe ${index} stale reader closed`)
  }
  check(registry.cellsInUse === 1, `cells in use ${registry.cellsInUse}`)
  check(registry.handle().buffer.byteLength > initial, "registry grew past its first two cells")
  check(
    clone.handle().buffer.byteLength === registry.handle().buffer.byteLength,
    "the clone sees the growth",
  )
  check(Atomics.load(heldCursor, 0) === 0x1234n, "the held cell was never reused")
  registry.leave(held)
  check(clone.cellsInUse === 0, "the last hold returned the cell")
  registry.collectProcess(1)
  registry.collectProcess(2)
}

/** The validity check runs after mapping and copying the pages and before the publication CAS. */
export async function holdPipeWrite({
  lifetime,
  handle,
  size,
  gate,
}: HeldPipeRequest): Promise<void> {
  await startWorkerLifetime(lifetime, (message) => globalThis.postMessage(message))
  const state = new PipeState(handle)
  const ring = state.writers[handle.slot]!
  const pause = () => {
    globalThis.postMessage("paused")
    Atomics.wait(gate, 0, 0)
    return false
  }
  ring.write(
    [new Uint8Array(size)],
    pause,
    state.sources.sequence,
    handle.incarnation,
    state.reservationOwner,
  )
  throw new Error("Writer returned before termination")
}

export async function browserPipeStop(): Promise<void> {
  const registry = new PipePublicationRegistry({ processCapacity: 4, cellsPerProcess: 4 })
  for (const pid of [1, 2, 3]) registry.registerProcess(pid)
  const pipe = new PipeController({ registry, maxWriters: 1, relay: "manual" })
  const pipes = new WorkerPipeBroker({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  pipes.attach(reader.handle())
  try {
    const pause = () => {
      check(writer.tryWrite([Uint8Array.of(1)]) === -PipeErrno.AGAIN, "second producer entered")
      check(!writer.readiness().writable, "busy ring reported writable")
      registry.revoke(writer.pid)
      check(pipeSharedPagesInUse(reader.handle()).bytes > 0, "revocation freed a live copy")
    }
    await killPipeWorker(pipes, writer, pause, "/process-client.js")
    const pages = pipeSharedPagesInUse(reader.handle())
    check(!pages.bytes && !pages.records, "physical exit left mapped pages")
    const next = pipe.retain(3, "write")
    const output = new Uint8Array(1)
    check(next.tryWrite([Uint8Array.of(42)]) === 1, "replacement could not write")
    next.close()
    check(reader.tryRead([output]) === 1 && output[0] === 42, "wrong replacement bytes")
    check(reader.tryRead([output]) === 0, "expected EOF after replacement")
  } finally {
    pipes.dispose()
    pipe.dispose()
  }
}
