import { afterEach, describe, expect, test } from "bun:test"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipePublicationRegistry } from "../proc/pipe/registry.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"
import { PipeRealm, eachStep } from "./fixtures/pipe-interleave.ts"

// An EPOLLET reader reads until EAGAIN and then waits for an event. So a write has to count as news
// once its bytes can be read, not when it takes its ticket.
const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
const READER = 10

const pipes: PipeController[] = []
afterEach(() => {
  for (const pipe of pipes.splice(0)) pipe.dispose()
})
function controller(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController({ relay: "manual", ...options })
  pipes.push(pipe)
  return pipe
}

/** Read as an EPOLLET program does after an event. Returns the byte count. */
function readAll(reader: PipeEndpoint): number {
  const buffer = new Uint8Array(4096)
  let total = 0
  for (;;) {
    const count = reader.tryRead([buffer])
    if (count === AGAIN) return total
    if (count <= 0) throw new Error(`read returned ${count}`)
    total += count
  }
}

describe("an edge-triggered reader gets every write", () => {
  const writing = new PipeRealm()
  for (const relay of [false, true])
    for (const writers of [1, 2])
      test(`${relay ? "relay" : "direct"}, ${writers} writer(s): it looks at every step of a write`, async () => {
        for (let step = 1, reached = true; reached; step++) {
          reached = false
          const pipe = controller()
          const reader = pipe.retain(READER, READ)
          const ends = [2, 3].slice(0, writers).map((pid) => pipe.retain(pid, WRITE))
          if (relay) pipe.retain(READER + 1, READ).close()
          const watch = await watchPipeEdges(pipe, reader)
          let got = 0
          /** One turn of its loop: wait without a timeout, then read if there was an event. */
          const look = () => {
            if (relay) pipe.pumpRelay()
            if (watch.wait() & PollEvent.POLLIN) got += readAll(reader)
          }
          const late = writing.adopt(ends.at(-1)!)
          expect(ends[0]!.tryWrite([new Uint8Array(4)])).toBe(4)
          eachStep(
            writing,
            (n) => {
              if (n !== step) return
              reached = true
              look()
            },
            () => expect(late.tryWrite([new Uint8Array(4)])).toBe(4),
          )
          for (let turn = 0; turn < 4; turn++) look()
          expect(got).toBe(8)
          watch.close()
          pipe.dispose()
        }
      })
})

describe("a writer that filled the pipe hears that it has room again", () => {
  const writing = new PipeRealm()
  const CAPACITY = 65_536
  // It may stop at a short count, or go on until EAGAIN.
  for (const untilRefused of [false, true])
    test(`it waits after ${untilRefused ? "EAGAIN" : "a short count"}, with a scan at every step before`, () => {
      for (let step = 1, reached = true; reached; step++) {
        reached = false
        const pipe = controller({ capacity: CAPACITY })
        const reader = pipe.retain(READER, READ)
        const writer = writing.adopt(pipe.retain(2, WRITE))
        const shared = new SharedPipe(pipe.sharedHandle())
        const scan = () => shared.epollState(RIGHT_FD_WRITE)
        let seen = scan().outSeq
        // A read since the last scan, so a scan during the write below counts as an edge.
        expect(writer.tryWrite([new Uint8Array(1)])).toBe(1)
        expect(readAll(reader)).toBe(1)
        eachStep(
          writing,
          (n) => {
            if (n !== step) return
            reached = true
            const state = scan()
            if (state.mask & PollEvent.POLLOUT) seen = state.outSeq
          },
          () => {
            expect(writer.tryWrite([new Uint8Array(CAPACITY + 1)])).toBe(CAPACITY)
            if (untilRefused) expect(writer.tryWrite([new Uint8Array(1)])).toBe(AGAIN)
          },
        )
        expect(readAll(reader)).toBe(CAPACITY)
        const state = scan()
        expect(state.mask & PollEvent.POLLOUT).toBe(PollEvent.POLLOUT)
        if (state.outSeq === seen) throw new Error(`no event after a scan at step ${step}`)
        pipe.dispose()
      }
    })
})

describe("the count of published bytes", () => {
  for (const maxWriters of [2, 16, 40])
    for (const registered of [false, true])
      test(`${maxWriters} slots, ${registered ? "registry" : "local"} cursors: only a write changes it`, () => {
        const registry = new PipePublicationRegistry({ processCapacity: 128, cellsPerProcess: 16 })
        const pipe = controller({ maxWriters, ...(registered ? { registry } : {}) })
        const enroll = (pid: number) => registered && registry.registerProcess(pid)
        enroll(READER)
        const reader = pipe.retain(READER, READ)
        const shared = new SharedPipe(pipe.sharedHandle())
        const count = () => shared.epollState(RIGHT_FD_READ).inSeq
        let before = count()
        // More writers than slots, so every slot changes hands.
        for (let pid = 100; pid < 100 + 2 * maxWriters + 1; pid++) {
          enroll(pid)
          const writer = pipe.retain(pid, WRITE)
          expect(count()).toBe(before)
          for (const size of [1, 7]) {
            expect(writer.tryWrite([new Uint8Array(size)])).toBe(size)
            const after = count()
            expect(after).not.toBe(before)
            before = after
          }
          expect(readAll(reader)).toBe(8)
          writer.close()
          expect(count()).toBe(before)
        }
      })
})
