import { afterEach, describe, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../proc/identity.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeErrno, type PipeController, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, auditPipePages, eachStep, plainRealm } from "./fixtures/pipe-interleave.ts"

// What a FIFO's reader gets once the last writer closed. The relay delivers the bytes, and another
// writer can open at any time. Two rules hold for every order below:
//  - a read that returned EAGAIN finds bytes, or the end, after the relay's next turn. Otherwise
//    the reader and the relay would wake each other for ever;
//  - a read beside a hangup is full, unless more than two pipefuls were staged.
const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
/** Not a power of two, so a lost, repeated or swapped page shows. */
const PERIOD = 251
const PAGE = 4096

const realm = new PipeRealm()
const pipes: { dispose(): void }[] = []
afterEach(() => {
  realm.clear()
  for (const pipe of pipes.splice(0)) pipe.dispose()
})

/** The pipe code of one Worker or the page. */
type PipeModule = { readonly pipes: Pick<PipeRealm["pipes"], "PipeController"> }

/** A FIFO in relay mode, with every byte numbered in the order it was accepted. */
class Fifo {
  readonly pipe: PipeController
  sent = 0
  received = 0
  constructor(
    readonly capacity: number,
    page: PipeModule = plainRealm,
  ) {
    this.pipe = new page.pipes.PipeController({ relay: "manual", capacity, reopenable: true })
    pipes.push(this.pipe)
  }
  async open(mode: PipeDirection): Promise<PipeEndpoint> {
    const shared = new SharedPipe(this.pipe.sharedHandle())
    const reservation = await shared.reopenHolderSlot(HOLDER, mode, new AbortController().signal)
    const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
    return plainRealm.adopt(this.pipe.bind(reservation!, cell(), cell()))
  }
  /** A reader that opened again while a writer held the FIFO. */
  static async relayed(capacity: number, page?: PipeModule) {
    const fifo = new Fifo(capacity, page)
    const writer = await fifo.open(WRITE)
    ;(await fifo.open(READ)).close()
    const reader = await fifo.open(READ)
    expect(fifo.pipe.mode).toBe("relay")
    return { fifo, writer, reader }
  }
  get left(): number {
    return this.sent - this.received
  }
  fill(writer: PipeEndpoint, size = this.capacity): number {
    const written = writer.tryWrite([
      Uint8Array.from({ length: size }, (_, at) => (this.sent + at) % PERIOD),
    ])
    this.sent += Math.max(0, written)
    return written
  }
  /** One read; its bytes have to be the next ones. */
  read(reader: PipeEndpoint, size: number): number {
    const buffer = new Uint8Array(size)
    const count = reader.tryRead([buffer])
    for (let at = 0; at < count; at++)
      if (buffer[at] !== (this.received + at) % PERIOD)
        throw new Error(`byte ${this.received + at} is ${buffer[at]}`)
    this.received += Math.max(0, count)
    return count
  }
  /** Read to the end. Returns the sizes of the reads that fell short of what they could hold. */
  drain(reader: PipeEndpoint, size: number): number[] {
    const short: number[] = []
    for (;;) {
      const most = Math.min(size, this.capacity, this.left)
      let count = this.read(reader, size)
      if (count === AGAIN) {
        this.pipe.pumpRelay()
        count = this.read(reader, size)
      }
      expect(count).not.toBe(AGAIN)
      if (count === 0) break
      if (count < most) short.push(count)
    }
    expect(this.left).toBe(0)
    // Its next turn returns the pages of the last delivery.
    this.pipe.pumpRelay()
    return short
  }
}

/** The reader asks for a pipeful, gets it delivered, and leaves without reading it. */
async function leaveUnread(fifo: Fifo, reader: PipeEndpoint): Promise<PipeEndpoint> {
  expect(fifo.read(reader, fifo.capacity)).toBe(AGAIN)
  fifo.pipe.pumpRelay()
  reader.close()
  fifo.pipe.pumpRelay()
  return fifo.open(READ)
}

describe("a FIFO whose ring is full at the last close", () => {
  for (const size of [PAGE, 3 * PAGE, 16_384, 32_768, 65_536, 131_072])
    test(`reads of ${size} bytes get a left delivery and the refill, in full`, async () => {
      const { fifo, writer, reader } = await Fifo.relayed(65_536)
      fifo.fill(writer)
      const next = await leaveUnread(fifo, reader)
      expect(fifo.fill(writer)).toBeGreaterThan(0)
      writer.close()
      expect(fifo.drain(next, size)).toEqual([])
      expect(auditPipePages(next.handle())).toEqual([])
    })

  // One writer that streams into the pipe and one reader, both open all the time.
  for (const act of ["refill", "refill and close", "close and write again"] as const)
    test(`a writer's ${act} at every step of one turn of the relay`, async () => {
      let steps = 0
      for (let step = 1, reached = true; reached; step++) {
        reached = false
        const { fifo, writer, reader } = await Fifo.relayed(4 * PAGE, realm)
        let last = writer
        fifo.fill(writer)
        expect(fifo.read(reader, fifo.capacity)).toBe(AGAIN)
        eachStep(
          realm,
          (n) => {
            if (n !== step) return
            reached = true
            steps++
            if (act !== "close and write again") fifo.fill(writer)
            if (act !== "refill") writer.close()
          },
          () => fifo.pipe.pumpRelay(),
        )
        if (act === "close and write again" && reached) {
          last = await fifo.open(WRITE)
          fifo.fill(last)
        }
        last.close()
        expect(fifo.drain(reader, fifo.capacity)).toEqual([])
      }
      expect(steps).toBeGreaterThan(50)
    })
})

// Each reader asks for a pipeful, leaves it unread and the writer fills the ring again: the most a
// FIFO can be made to hold.
async function pileUp(capacity: number, rounds: number) {
  const opened = await Fifo.relayed(capacity)
  const { fifo } = opened
  let { writer, reader } = opened
  let most = 0
  let refused = 0
  for (let round = 0; round < rounds; round++) {
    const written = fifo.fill(writer)
    if (written < capacity) refused++
    most = Math.max(most, fifo.left)
    writer.close()
    // The relay stages after the last close. One end stays open throughout, or the FIFO retires.
    expect(fifo.read(reader, capacity)).toBe(AGAIN)
    fifo.pipe.pumpRelay()
    writer = await fifo.open(WRITE)
    reader.close()
    fifo.pipe.pumpRelay()
    reader = await fifo.open(READ)
  }
  // A last writer fills the ring, so that a delivery finds the fewest free pages.
  fifo.fill(writer)
  most = Math.max(most, fifo.left)
  writer.close()
  return { fifo, reader, most, refused }
}

describe("a FIFO whose writers come back while nobody reads", () => {
  for (const capacity of [4 * PAGE, 65_536])
    for (const size of [1, PAGE, capacity, 2 * capacity])
      test(`${capacity} bytes: holds three pipefuls at most, and reads of ${size} get all`, async () => {
        const { fifo, reader, most, refused } = await pileUp(capacity, 24)
        expect(most).toBeGreaterThan(2 * capacity)
        expect(most).toBeLessThanOrEqual(3 * capacity)
        expect(refused).toBeGreaterThan(10)
        if (size === 1) for (let n = 0; n < PERIOD; n++) readOne(fifo, reader)
        const short = fifo.drain(reader, Math.max(size, PAGE))
        // Beyond two staged pipefuls the ring keeps its pages, and then a read can be short.
        if (size >= capacity) expect(short.length).toBeGreaterThan(0)
        expect(auditPipePages(reader.handle())).toEqual([])
      })
})

function readOne(fifo: Fifo, reader: PipeEndpoint): void {
  if (fifo.read(reader, 1) === 1) return
  fifo.pipe.pumpRelay()
  expect(fifo.read(reader, 1)).toBe(1)
}

/** Numbers below a limit, the same ones each run. */
function randomNumbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 16) % below
  }
}

/** Writers and a reader come, go and leave bytes. Returns the reader, and the most it ever held. */
async function randomTurns(
  { fifo, writer, reader }: Awaited<ReturnType<typeof Fifo.relayed>>,
  random: (below: number) => number,
): Promise<{ reader: PipeEndpoint; most: number }> {
  let most = 0
  const maybeRead = () => {
    if (random(2)) fifo.read(reader, 1 + random(2 * fifo.capacity))
    if (random(2)) fifo.pipe.pumpRelay()
  }
  for (let turn = 0; turn < 24; turn++) {
    fifo.fill(writer, 1 + random(fifo.capacity))
    most = Math.max(most, fifo.left)
    if (random(3) === 0) {
      writer.close()
      maybeRead()
      writer = await fifo.open(WRITE)
    }
    maybeRead()
    if (random(6) > 0) continue
    reader.close()
    fifo.pipe.pumpRelay()
    reader = await fifo.open(READ)
  }
  writer.close()
  return { reader, most }
}

test("random writers, readers and sizes always finish, and are short only above the limit", async () => {
  const random = randomNumbers(11)
  for (let round = 0; round < 300; round++) {
    const opened = await Fifo.relayed(PAGE << random(3))
    const { fifo } = opened
    const { reader, most } = await randomTurns(opened, random)
    expect(most).toBeLessThanOrEqual(3 * fifo.capacity)
    const held = fifo.left
    const short = fifo.drain(reader, 1 + random(2 * fifo.capacity))
    if (held <= 2 * fifo.capacity) expect(short).toEqual([])
    expect(auditPipePages(reader.handle())).toEqual([])
  }
})
