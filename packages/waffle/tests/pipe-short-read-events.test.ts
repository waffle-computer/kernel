import { afterEach, describe, expect, test } from "bun:test"
import { RIGHT_FD_READ } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipeControl, PipeMode } from "../proc/pipe/control.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"
import { PipeRealm, eachStep } from "./fixtures/pipe-interleave.ts"

// After an EPOLLET event a program may read until a read comes back short and then wait again, as
// epoll(7) allows and tokio does. On Linux a short read found the pipe empty. Here one can also stop
// at the end of a relay delivery or at a byte another reader took, so it has to give another event.
const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
const READER = 10
const SECOND_READER = 11
const WRITER = 20
/** Waits without an event and with a relay turn each, after which nothing can arrive any more. */
const IDLE_WAITS = 8

const realms = { reader: new PipeRealm(), other: new PipeRealm(), scan: new PipeRealm() }
const pipes: PipeController[] = []
afterEach(() => {
  for (const pipe of pipes.splice(0)) pipe.dispose()
})

/** In `relay` mode the second reader is another process, otherwise another thread. */
function open(relay: boolean) {
  const pipe = new PipeController({ relay: "manual" })
  pipes.push(pipe)
  const reader = pipe.retain(READER, READ)
  const writer = pipe.retain(WRITER, WRITE)
  const second = relay ? pipe.retain(SECOND_READER, READ) : reader
  return { pipe, reader, writer, second }
}

/** One read: its byte count, or 0 for `EAGAIN`. */
function take(end: PipeEndpoint, size: number): number {
  const count = end.tryRead([new Uint8Array(size)])
  if (count < 0 && count !== AGAIN) throw new Error(`read returned ${count}`)
  return Math.max(count, 0)
}

const Act = {
  SCAN: "a wait",
  RELAY: "the relay",
  WRITE: "a write",
  BURST: "nine writes",
  ASK: "a read",
  OTHER: "the other reader",
  CLOSE: "the writer's close",
} as const
type Act = (typeof Act)[keyof typeof Act]

/** What happened before the read under test. Each leaves more in the pipe than one delivery holds. */
const BEFORE: readonly (readonly Act[])[] = [
  [Act.WRITE, Act.ASK, Act.RELAY, Act.BURST],
  [Act.ASK, Act.WRITE, Act.RELAY, Act.SCAN, Act.BURST],
  [Act.ASK, Act.BURST, Act.RELAY, Act.SCAN, Act.WRITE, Act.OTHER, Act.RELAY],
]
/** What happens at one atomic step of that read. */
const DURING: readonly (readonly Act[])[] = [
  [Act.SCAN],
  [Act.RELAY],
  [Act.WRITE],
  [Act.WRITE, Act.SCAN],
  [Act.WRITE, Act.RELAY, Act.SCAN],
  [Act.OTHER],
  [Act.OTHER, Act.RELAY, Act.SCAN],
  [Act.WRITE, Act.OTHER, Act.RELAY],
  [Act.CLOSE],
  [Act.WRITE, Act.CLOSE, Act.RELAY],
]

/** An event loop that reads `size` bytes at a time, and everything that can meet it. */
async function eventLoop(relay: boolean, size: number) {
  const { pipe, reader, writer, second } = open(relay)
  const watch = await watchPipeEdges(pipe, reader)
  const mine = realms.reader.adopt(reader)
  const other = realms.other.adopt(second)
  const bytes = { written: 0, read: 0 }
  let event = false
  let closed = false
  const write = (count: number) => {
    for (let index = 0; index < count && !closed; index++)
      bytes.written += writer.tryWrite([new Uint8Array(1)])
  }
  const read = () => {
    const count = take(mine, size)
    bytes.read += count
    return count
  }
  const wait = () => {
    if (watch.wait()) event = true
  }
  const acts: Record<Act, () => void> = {
    [Act.SCAN]: wait,
    [Act.RELAY]: () => pipe.pumpRelay(),
    [Act.WRITE]: () => write(1),
    [Act.BURST]: () => write(9),
    [Act.ASK]: () => {
      // It reads because of an event, so none is left over.
      event = false
      read()
    },
    [Act.OTHER]: () => void (bytes.read += take(other, 4)),
    [Act.CLOSE]: () => {
      if (!closed) writer.close()
      closed = true
    },
  }
  return {
    bytes,
    read,
    act: (names: readonly Act[]) => {
      for (const name of names) acts[name]()
    },
    /** Wait for the event that the read under test answers. */
    takeEvent() {
      wait()
      event = false
    },
    /** Go on waiting and reading after a read of `last` bytes, until no more events come. */
    finish(last: number) {
      for (let count = last; count === size;) count = read()
      for (let idle = 0; idle < IDLE_WAITS; idle++) {
        pipe.pumpRelay()
        wait()
        if (!event) continue
        event = false
        idle = 0
        while (read() === size) continue
      }
    },
    close: () => watch.close(),
  }
}

/** Run `before`, then the read under test with `during` at every atomic step of it. */
async function lostBytes(
  relay: boolean,
  size: number,
  before: readonly Act[],
  during: readonly Act[],
): Promise<string[]> {
  const lost: string[] = []
  for (let step = 1, reached = true; reached; step++) {
    reached = false
    const loop = await eventLoop(relay, size)
    loop.act(before)
    loop.takeEvent()
    const act = (n: number) => {
      if (n !== step) return
      reached = true
      loop.act(during)
    }
    loop.finish(eachStep(realms.reader, act, loop.read))
    const { written, read } = loop.bytes
    if (read < written) lost.push(`${during.join(" and ")} at step ${step}: ${read}/${written}`)
    loop.close()
  }
  return lost
}

describe("an edge-triggered reader that stops at a short read gets every byte", () => {
  const orders = BEFORE.flatMap((before) => DURING.map((during) => [before, during] as const))
  for (const relay of [false, true])
    for (const size of [8, 64])
      test(`${relay ? "relay" : "direct"}, reads of ${size}: every step of a read`, async () => {
        for (const [before, during] of orders)
          expect(await lostBytes(relay, size, before, during)).toEqual([])
      })
})

describe("the first look of a watch", () => {
  const WRITTEN = 9

  /**
   * Look for the first time while, at each atomic step of it and right after it, another thread
   * reads `size` bytes and asks for more. Calls `check` with what that read saw and gave.
   */
  function lookAcross(
    size: number,
    relayStarts: boolean,
    check: (one: {
      /** Whether the pipe was already marked as watched when the thread read. */
      readonly marked: boolean
      readonly during: boolean
      /** Whether the first look reports bytes. Its report comes after a read that ran during it. */
      readonly readable: boolean
      /** Whether the next look is a new event. */
      readonly event: boolean
    }) => void,
  ): void {
    for (let step = 1, reached = true; reached; step++) {
      reached = false
      const { pipe, reader, writer } = open(false)
      const { buffer } = reader.handle()
      const mode = new Int32Array(buffer)
      const isMarked = () => (mode[PipeControl.MODE]! & PipeMode.WATCHED) !== 0
      const shared = new realms.scan.pipes.SharedPipe(pipe.sharedHandle())
      const other = realms.other.adopt(reader)
      for (let index = 0; index < WRITTEN; index++) writer.tryWrite([new Uint8Array(1)])
      let marked = true
      const read = () => {
        marked = isMarked()
        if (relayStarts) {
          pipe.retain(SECOND_READER, READ)
          expect(take(other, 64)).toBe(0)
          pipe.pumpRelay()
        }
        expect(other.tryRead([new Uint8Array(size)], 64)).toBe(size)
      }
      const act = (n: number) => {
        if (n !== step) return
        reached = true
        read()
      }
      const first = eachStep(realms.scan, act, () => shared.epollState(RIGHT_FD_READ))
      if (!reached) read()
      expect(isMarked()).toBe(true)
      const next = shared.epollState(RIGHT_FD_READ)
      check({
        marked,
        during: reached,
        readable: (first.mask & PollEvent.POLLIN) !== 0,
        event: (next.mask & PollEvent.POLLIN) !== 0 && next.inSeq !== first.inSeq,
      })
    }
  }

  for (const relayStarts of [false, true]) {
    const suffix = relayStarts ? ", while the relay starts" : ""
    test(`counts after it marked the pipe${suffix}`, () => {
      const unmarked: boolean[] = []
      lookAcross(WRITTEN, relayStarts, ({ marked, readable }) => {
        if (!marked) unmarked.push(readable)
      })
      // Those reads emptied the pipe without seeing the mark, so the look must not count their bytes.
      expect(unmarked.length).toBeGreaterThan(0)
      expect(unmarked).not.toContain(true)
    })

    test(`misses no read that leaves bytes behind${suffix}`, () => {
      lookAcross(WRITTEN - 5, relayStarts, ({ during, readable, event }) => {
        expect(readable).toBe(true)
        if (!during) expect(event).toBe(true)
      })
    })
  }
})

describe("a read gives an event only when it fell short and left bytes", () => {
  for (const relay of [false, true]) {
    const mode = relay ? "relay" : "direct"
    /** How far a read moves the watch's counter. `size` is its buffer, `asked` what it wanted. */
    function eventsOf(size: number, asked: number): number {
      const { pipe, reader, writer } = open(relay)
      const shared = new SharedPipe(pipe.sharedHandle())
      const count = () => shared.epollState(RIGHT_FD_READ).inSeq
      writer.tryWrite([new Uint8Array(9)])
      if (relay) take(reader, 64)
      pipe.pumpRelay()
      const before = count()
      expect(reader.tryRead([new Uint8Array(size)], asked)).toBe(Math.min(size, 9))
      return count() - before
    }

    test(`${mode}: a read that took everything`, () => expect(eventsOf(64, 64)).toBe(0))
    test(`${mode}: a read that filled its buffer`, () => expect(eventsOf(4, 4)).toBe(0))
    // One kernel reply carries less than a large read asks for.
    test(`${mode}: a reply that carried less than the read asked for`, () =>
      expect(eventsOf(4, 64)).not.toBe(0))
  }
})
