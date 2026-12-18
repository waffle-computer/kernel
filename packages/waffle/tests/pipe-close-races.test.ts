import { afterEach, describe, expect, test } from "bun:test"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pipePollState } from "../core/wasi/poll-state.js"
import { PipeController, PipeErrno, pipeRingOffset, type PipeEndpoint } from "../proc/pipes.js"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"

// Another process opens or closes an end while this one reads, writes or polls. Each case runs
// that step before every atomic load the call makes, on a fresh pipe each time, and compares the
// results with what Linux allows: the answer from before the step or the one from after it.

const controllers: PipeController[] = []
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

const AGAIN = -PipeErrno.AGAIN
const BROKEN = -PipeErrno.PIPE
const END_OF_FILE = 0
const { POLLIN, POLLOUT, POLLERR, POLLHUP } = PollEvent
const NOTHING_READY = 0
const byte = new Uint8Array([80])

interface Race {
  /** What another process does during the call. */
  readonly step: () => void
  readonly call: () => number
  /** Checks on the pipe once the step and the call are both done. */
  readonly after?: (result: number) => void
}
type Ends = ReturnType<typeof makePipe>

function makePipe(relay: boolean) {
  const realm = new PipeRealm()
  const pipe = new PipeController({ relay: "manual" })
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  const writer = pipe.retain(2, PipeDirection.WRITE)
  // A second reader process makes the pipe relay for good.
  if (relay) pipe.retain(3, PipeDirection.READ).close()
  const view = new realm.pipes.SharedPipe(pipe.sharedHandle())
  return { realm, pipe, reader, writer, view }
}

/** Every result of `call` with `step` run before one of its atomic loads, for each load. */
function resultsOf(relay: boolean, prepare: (ends: Ends) => Race): number[] {
  const results = new Set<number>()
  for (let at = 1; ; at++) {
    const ends = makePipe(relay)
    const { step, call, after } = prepare(ends)
    const { atomics } = ends.realm
    const { load } = atomics
    let loads = 0
    atomics.load = ((array: Int32Array, index: number) => {
      if (++loads === at) step()
      return load(array, index)
    }) as typeof load
    const result = call()
    atomics.load = load
    if (loads < at) break
    after?.(result)
    results.add(result)
  }
  return Array.from(results).toSorted((left, right) => left - right)
}
function expectOnly(results: readonly number[], allowed: readonly number[]): void {
  expect(results.length).toBeGreaterThan(0)
  expect(results.filter((result) => !allowed.includes(result))).toEqual([])
}

const read = (end: PipeEndpoint) => end.tryRead([new Uint8Array(4)])
const pollRead = (end: PipeEndpoint) => pipePollState(RIGHT_FD_READ, end.readiness())
const pollWrite = (end: PipeEndpoint) => pipePollState(RIGHT_FD_WRITE, end.readiness())
/** A read end's two ways to report readiness, which must agree. */
const readPolls = {
  poll: ({ realm, reader }: Ends) => {
    const end = realm.adopt(reader)
    return () => pollRead(end)
  },
  epoll:
    ({ view }: Ends) =>
    () =>
      view.epollState(RIGHT_FD_READ).mask,
}
const writePolls = {
  poll: ({ realm, writer }: Ends) => {
    const end = realm.adopt(writer)
    return () => pollWrite(end)
  },
  epoll:
    ({ view }: Ends) =>
    () =>
      view.epollState(RIGHT_FD_WRITE).mask,
}

// The last writer writes and closes while another reader opens, and the relay takes the byte out of
// the writer's ring. The first reader then finds no writers and an empty ring, but not the end.
test("a byte the relay just took is read before end of file", () => {
  const results = resultsOf(false, ({ realm, pipe, reader, writer }) => {
    const first = realm.adopt(reader)
    let second: PipeEndpoint | undefined
    return {
      step: () => {
        writer.tryWrite([byte])
        writer.close()
        second = pipe.retain(4, PipeDirection.READ)
        read(second)
        pipe.pumpRelay()
      },
      call: () => read(first),
      after: (result) => {
        expect(result).not.toBe(END_OF_FILE)
        const bytes = Math.max(result, 0) + Math.max(read(second!), 0)
        expect(bytes).toBe(1)
        pipe.pumpRelay()
        expect(read(first)).toBe(END_OF_FILE)
        expect(read(second!)).toBe(END_OF_FILE)
      },
    }
  })
  expectOnly(results, [AGAIN, 1])
})

describe("a pipe with no readers", () => {
  const steps: Record<string, (ends: Ends) => () => void> = {
    "another writer closes": ({ pipe }) => {
      const other = pipe.retain(4, PipeDirection.WRITE)
      return () => other.close()
    },
    "another writer opens": ({ pipe }) => {
      return () => void pipe.retain(4, PipeDirection.WRITE)
    },
    "a reader opens and closes": ({ pipe }) => {
      return () => pipe.retain(4, PipeDirection.READ).close()
    },
  }
  for (const [name, stepOf] of Object.entries(steps)) {
    test(`refuses a write while ${name}`, () => {
      const results = resultsOf(false, (ends) => {
        const writer = ends.realm.adopt(ends.writer)
        const step = stepOf(ends)
        ends.reader.close()
        return { step, call: () => writer.tryWrite([byte]) }
      })
      // A reader that was there for a moment could have let the write in.
      expectOnly(results, name.startsWith("a reader") ? [BROKEN, 1] : [BROKEN])
    })
    for (const [kind, poll] of Object.entries(writePolls)) {
      test(`reports the error to ${kind} while ${name}`, () => {
        const results = resultsOf(false, (ends) => {
          const call = poll(ends)
          const step = stepOf(ends)
          ends.reader.close()
          return { step, call }
        })
        const broken = POLLOUT | POLLERR
        expectOnly(results, name.startsWith("a reader") ? [broken, POLLOUT] : [broken])
      })
    }
  }

  test("takes a write from the moment a reader opens", () => {
    const results = resultsOf(false, (ends) => {
      const writer = ends.realm.adopt(ends.writer)
      ends.reader.close()
      return {
        step: () => void ends.pipe.retain(4, PipeDirection.READ),
        call: () => writer.tryWrite([byte]),
      }
    })
    expectOnly(results, [BROKEN, 1])
  })
})

for (const relay of [false, true]) {
  const mode = relay ? "relay" : "direct"

  describe(`a ${mode} pipe with no writers`, () => {
    const steps: Record<string, (ends: Ends) => () => void> = {
      "another reader opens": ({ pipe }) => {
        return () => void pipe.retain(4, PipeDirection.READ)
      },
      "a writer opens and closes": ({ pipe }) => {
        return () => pipe.retain(4, PipeDirection.WRITE).close()
      },
    }
    for (const [name, stepOf] of Object.entries(steps)) {
      const brieflyOpen = name.startsWith("a writer")
      test(`ends a read while ${name}`, () => {
        const results = resultsOf(relay, (ends) => {
          const reader = ends.realm.adopt(ends.reader)
          ends.writer.close()
          return { step: stepOf(ends), call: () => read(reader) }
        })
        expectOnly(results, brieflyOpen ? [END_OF_FILE, AGAIN] : [END_OF_FILE])
      })
      for (const [kind, poll] of Object.entries(readPolls)) {
        test(`reports the hangup to ${kind} while ${name}`, () => {
          const results = resultsOf(relay, (ends) => {
            const call = poll(ends)
            ends.writer.close()
            return { step: stepOf(ends), call }
          })
          expectOnly(results, brieflyOpen ? [POLLHUP, NOTHING_READY] : [POLLHUP])
        })
        test(`reports its unread bytes and the hangup to ${kind} while ${name}`, () => {
          const results = resultsOf(relay, (ends) => {
            const call = poll(ends)
            ends.writer.tryWrite([byte])
            ends.writer.close()
            return { step: stepOf(ends), call }
          })
          expectOnly(results, brieflyOpen ? [POLLIN | POLLHUP, POLLIN] : [POLLIN | POLLHUP])
        })
      }
    }
  })

  describe(`a ${mode} pipe whose last writer writes and closes`, () => {
    const steps: Record<string, (ends: Ends) => () => void> = {
      "at once": ({ writer }) => {
        return () => {
          writer.tryWrite([byte])
          writer.close()
        }
      },
      // The supervisor takes the byte out of the writer's ring.
      "before a reader opens and the relay runs": ({ pipe, writer }) => {
        return () => {
          writer.tryWrite([byte])
          writer.close()
          read(pipe.retain(4, PipeDirection.READ))
          pipe.pumpRelay()
        }
      },
    }
    for (const [name, stepOf] of Object.entries(steps)) {
      test(`never ends a read before the last byte, ${name}`, () => {
        const results = resultsOf(relay, (ends) => {
          const reader = ends.realm.adopt(ends.reader)
          return { step: stepOf(ends), call: () => read(reader) }
        })
        expectOnly(results, [AGAIN, 1])
      })
      for (const [kind, poll] of Object.entries(readPolls)) {
        test(`never reports the hangup to ${kind} without the last byte, ${name}`, () => {
          const results = resultsOf(relay, (ends) => {
            return { call: poll(ends), step: stepOf(ends) }
          })
          expectOnly(results, [NOTHING_READY, POLLIN, POLLIN | POLLHUP])
        })
      }
    }
  })
}

// An edge-triggered watch reports again when `errHupSeq` changes. If a check looked at the writers
// once for the hangup and once for `errHupSeq`, the next check could report the same close again.
test("a check that reports the last close leaves no second event for it", () => {
  const results = resultsOf(false, ({ view, writer }) => {
    let reported = 0
    return {
      step: () => writer.close(),
      call: () => {
        const { mask, errHupSeq } = view.epollState(RIGHT_FD_READ)
        reported = errHupSeq
        return mask
      },
      after: (mask) => {
        const next = view.epollState(RIGHT_FD_READ)
        expect(next.mask).toBe(POLLHUP)
        expect(next.errHupSeq === reported).toBe(mask === POLLHUP)
      },
    }
  })
  expect(results).toEqual([NOTHING_READY, POLLHUP])
})

// A new reader takes slot 0 while the old one in slot 1 closes. A scan that passed slot 0 too early
// and slot 1 too late sees no live reader, though there was one at every moment.
const ATOMICS = ["load", "store", "add", "compareExchange", "or", "and", "notify"] as const
type Operation = (typeof ATOMICS)[number]
const OPENER = 20
const READER_EPOCH_AT = 4

class Stopped extends Error {}
/** Run `step` as a process that stops for good right before the operation `last` accepts. */
function runUntil(
  realm: PipeRealm,
  last: (name: Operation, word: ArrayBufferView, value: unknown) => boolean,
  step: () => void,
): void {
  const atomics = realm.atomics as unknown as Record<Operation, (...args: unknown[]) => unknown>
  // `Atomics` functions are not enumerable, so a spread would copy none of them.
  const saved = Object.fromEntries(
    ATOMICS.map((name) => [name, atomics[name]] as const),
  ) as typeof atomics
  let stopped = false
  for (const name of ATOMICS)
    atomics[name] = (...args) => {
      stopped ||= last(name, args[0] as ArrayBufferView, args[2])
      if (stopped) throw new Stopped()
      return saved[name](...args)
    }
  try {
    expect(step).toThrow(Stopped)
  } finally {
    Object.assign(atomics, saved)
  }
}
function twoSlots() {
  const pipe = new PipeController({ relay: "manual", maxReaders: 2 })
  controllers.push(pipe)
  const old = pipe.retain(1, PipeDirection.READ)
  const writer = pipe.retain(2, PipeDirection.WRITE)
  expect(old.handle().slot).toBe(1)
  const shared = pipe.sharedHandle()
  return {
    old: realms.closer.adopt(old),
    writer: realms.writer.adopt(writer),
    open: () => new realms.opener.pipes.SharedPipe(shared).reserve(OPENER, PipeDirection.READ),
    owner: new Int32Array(shared.buffer, pipeRingOffset({ ...old.handle(), slot: 0 }), 1),
    epoch: new Int32Array(shared.buffer, READER_EPOCH_AT, 1),
  }
}
const realms = { writer: new PipeRealm(), opener: new PipeRealm(), closer: new PipeRealm() }
/** `call`'s result with `step` run before one of its atomic loads, for each load. */
function atEachLoad(prepare: () => { step: () => void; call: () => number }): number[] {
  const { atomics } = realms.writer
  const { load } = atomics
  const results: number[] = []
  for (let at = 1; ; at++) {
    const { step, call } = prepare()
    let loads = 0
    atomics.load = ((array: Int32Array, index: number) => {
      if (++loads === at) step()
      return load(array, index)
    }) as typeof load
    const result = call()
    atomics.load = load
    if (loads < at) return results
    results.push(result)
  }
}

/** Both stop before they announce what they did: only the opener's admission shows. */
function announces(name: Operation, word: ArrayBufferView): boolean {
  return name === "add" && word.byteOffset === 0 && word.byteLength > READER_EPOCH_AT
}
function bothStopBeforeAnnouncing() {
  const { old, writer, open, owner } = twoSlots()
  return {
    step: () => {
      runUntil(realms.opener, announces, open)
      expect(Atomics.load(owner, 0)).toBe(OPENER)
      runUntil(realms.closer, announces, () => old.close())
    },
    call: () => pollWrite(writer),
  }
}
/** The opener is admitted and one store away from being live; then it opens and the old closes. */
function openerOneStoreAway() {
  const { old, writer, open, owner, epoch } = twoSlots()
  const becomesLive = (name: Operation, word: ArrayBufferView, value: unknown) =>
    name === "store" && word.byteOffset === owner.byteOffset && value === OPENER
  runUntil(realms.opener, becomesLive, open)
  return {
    step: () => {
      Atomics.store(owner, 0, OPENER)
      Atomics.add(epoch, 0, 1)
      old.close()
    },
    call: () => writer.tryWrite([byte]),
  }
}

describe("a reader that opens while the only other one closes", () => {
  test("the write end never reports that its readers are gone", () => {
    expectOnly(atEachLoad(bothStopBeforeAnnouncing), [NOTHING_READY, POLLOUT])
  })

  test("a write goes through, as one reader or the other is there throughout", () => {
    expectOnly(atEachLoad(openerOneStoreAway), [1])
  })
})

// After the last close a relay read can return EAGAIN while the bytes wait for a delivery. An
// `EPOLLET` watch must still hear when that read would get on, as the kernel's registry reports it.
describe("an edge-triggered watch after the last close", () => {
  async function watched() {
    const pipe = new PipeController({ relay: "manual" })
    controllers.push(pipe)
    const reader = pipe.retain(10, PipeDirection.READ)
    const other = pipe.retain(11, PipeDirection.READ)
    const writer = pipe.retain(12, PipeDirection.WRITE)
    return { pipe, reader, other, writer, watch: await watchPipeEdges(pipe, reader) }
  }
  function readOne(end: PipeEndpoint): number {
    return end.tryRead([new Uint8Array(1)])
  }

  test("on a direct pipe hears the bytes, the close and nothing for the read after it", async () => {
    const pipe = new PipeController({ relay: "manual" })
    controllers.push(pipe)
    const reader = pipe.retain(10, PipeDirection.READ)
    const writer = pipe.retain(12, PipeDirection.WRITE)
    const watch = await watchPipeEdges(pipe, reader)
    expect(writer.tryWrite([byte])).toBe(1)
    expect(watch.wait()).toBe(POLLIN)
    writer.close()
    expect(watch.wait()).toBe(POLLIN | POLLHUP)
    expect(readOne(reader)).toBe(1)
    expect(watch.wait()).toBe(NOTHING_READY)
    expect(readOne(reader)).toBe(END_OF_FILE)
    watch.close()
  })

  test("hears the end once another reader drains the last byte", async () => {
    const { pipe, reader, other, writer, watch } = await watched()
    expect(readOne(other)).toBe(AGAIN)
    expect(writer.tryWrite([byte])).toBe(1)
    writer.close()
    expect(watch.wait()).toBe(POLLIN | POLLHUP)
    // The delivery to the other reader is an edge here too, as Linux wakes every reader.
    pipe.pumpRelay()
    watch.wait()
    expect(readOne(reader)).toBe(AGAIN)
    expect(watch.wait()).toBe(NOTHING_READY)
    expect(readOne(other)).toBe(1)
    expect(watch.wait() & POLLHUP).toBe(POLLHUP)
    expect(readOne(reader)).toBe(END_OF_FILE)
    watch.close()
  })

  test("hears the delivery a read that returned EAGAIN waits for", async () => {
    const { pipe, reader, writer, watch } = await watched()
    expect(writer.tryWrite([byte])).toBe(1)
    writer.close()
    expect(watch.wait()).toBe(POLLIN | POLLHUP)
    expect(readOne(reader)).toBe(AGAIN)
    expect(watch.wait()).toBe(NOTHING_READY)
    pipe.pumpRelay()
    expect(watch.wait() & POLLIN).toBe(POLLIN)
    expect(readOne(reader)).toBe(1)
    expect(readOne(reader)).toBe(END_OF_FILE)
    watch.close()
  })

  test("two readers that take turns do not take the last byte from each other for ever", async () => {
    const { pipe, reader, other, writer, watch } = await watched()
    const otherWatch = await watchPipeEdges(pipe, other)
    const turns = [
      { end: reader, edges: watch },
      { end: other, edges: otherWatch },
    ]
    expect(writer.tryWrite([byte])).toBe(1)
    writer.close()
    let read = 0
    for (let turn = 0; turn < 64 && read === 0; turn++) {
      const { end, edges } = turns[turn % turns.length]!
      if (edges.wait() === NOTHING_READY) continue
      read = Math.max(readOne(end), 0)
      pipe.pumpRelay()
    }
    expect(read).toBe(1)
    watch.close()
    otherWatch.close()
  })
})
