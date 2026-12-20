import { expect, test } from "bun:test"
import {
  clearPipeReservation,
  initializeBootstrapClaim,
  pipeReservationOwner,
} from "../core/control/bootstrap-claim.ts"
import {
  attachPipeEndpoint,
  PipeController,
  PipePublicationRegistry,
  type PipeEndpoint,
} from "../proc/pipes.js"
import { MOST_FREE_FRAMES, overflows } from "./fixtures/stack-depths.js"

// A process's stack can end at any call inside a pipe operation, with the `catch` and `finally`
// blocks on the way out running, or ending again, in what is left. Each test ends it at every
// depth in turn, does what the page does once the process's Worker has stopped, and checks that
// the other process on the pipe finds its end, and that a new process can write to it. As for a
// killed Worker, a slot it was reserving is given up and not used again.

const PEER = 1
const VICTIM = 2
const NEXT = 3
const CHILD = 4
const GONE = 5
const WRITER_SLOTS = 2
const TEST_CAP_MS = 120_000
const bytes = Uint8Array.of(10, 11, 12)

/** With `usedSlot`, every other writer slot once belonged to a process that closed it. */
function openPipe(victimWrites: boolean, usedSlot: boolean) {
  const registry = new PipePublicationRegistry({ processCapacity: 8, cellsPerProcess: 8 })
  for (const pid of [PEER, VICTIM, NEXT, CHILD, GONE]) registry.registerProcess(pid)
  const pipe = new PipeController({
    registry,
    maxWriters: WRITER_SLOTS,
    maxReaders: 2,
    relay: "manual",
  })
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  const peer = pipe.retain(PEER, victimWrites ? "read" : "write")
  const end = pipe.retain(VICTIM, victimWrites ? "write" : "read")
  if (!victimWrites) peer.tryWrite([bytes])
  if (usedSlot) pipe.retain(GONE, "write").close()
  const victim = attachPipeEndpoint({ ...end.handle(), bootstrapClaim: claim.buffer })
  return {
    pipe,
    peer,
    victim,
    /** What the page does when it has stopped the victim's Worker and its process ended. */
    recover() {
      const owner = pipeReservationOwner(claim)
      if (clearPipeReservation(claim)) pipe.recoverReservations(owner)
      pipe.acknowledgeWorkerStopped(owner)
      pipe.revoke(VICTIM)
      pipe.revoke(CHILD)
    },
  }
}

/** Read what is left, and return what the read after it answers. */
function drained(reader: PipeEndpoint): number {
  const out = new Uint8Array(bytes.length)
  for (;;) {
    const count = reader.tryRead([out])
    if (count <= 0) return count
  }
}

/** What the peer and a new process find, as one text a failing depth can be read from. */
function health({ pipe, peer }: ReturnType<typeof openPipe>, victimWrites: boolean): string {
  try {
    if (victimWrites) {
      const end = drained(peer)
      if (end !== 0) return `the reader got ${end}, not end of file`
      const writer = pipe.retain(NEXT, "write")
      const moved = [writer.tryWrite([bytes]), peer.tryRead([new Uint8Array(bytes.length)])]
      return moved.every((count) => count === bytes.length) ? "healthy" : moved.join(" ")
    }
    const refused = peer.tryWrite([bytes])
    if (refused >= 0) return `the writer wrote ${refused} bytes to nobody`
    return "healthy"
  } catch (error) {
    return String(error)
  }
}

const operations = [
  { name: "write", writes: true, run: (end: PipeEndpoint) => void end.tryWrite([bytes]) },
  {
    name: "read",
    writes: false,
    run: (end: PipeEndpoint) => void end.tryRead([new Uint8Array(bytes.length)]),
  },
  { name: "close", writes: true, run: (end: PipeEndpoint) => end.close() },
  { name: "duplicate", writes: true, run: (end: PipeEndpoint) => void end.retainSuccessor() },
  { name: "hand to a child", writes: true, run: (end: PipeEndpoint) => void end.inherit(CHILD) },
  {
    name: "hand to a child in a used slot",
    writes: true,
    usedSlot: true,
    run: (end: PipeEndpoint) => void end.inherit(CHILD),
  },
] as const

for (const { name, writes, run, ...setup } of operations)
  test(
    `a pipe survives a process whose stack ends inside its ${name}`,
    () => {
      const found = new Map<string, number[]>()
      let inside = 0
      for (let free = 0; free < MOST_FREE_FRAMES; free++) {
        const opened = openPipe(writes, "usedSlot" in setup)
        if (overflows(free, () => run(opened.victim))) inside++
        opened.recover()
        const result = health(opened, writes)
        const depths = found.get(result) ?? []
        found.set(result, depths)
        depths.push(free)
        opened.pipe.dispose()
      }
      found.delete("healthy")
      expect(Object.fromEntries(found)).toEqual({})
      // From no room for the call to more than it needs, so no depth inside it was left out.
      expect(inside).toBeGreaterThan(0)
      expect(inside).toBeLessThan(MOST_FREE_FRAMES)
    },
    TEST_CAP_MS,
  )
