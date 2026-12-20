import { describe, expect, spyOn, test } from "bun:test"
import { PipeReturns, inheritedPipes } from "../browser/process-broker/pipes/returns.js"
import { PipeDirection } from "../core/slot-kind.js"
import { createSharedControlAllocator, CONTROL_GRANT_STATE_BYTES } from "../memory/control.js"
import { PipeControl, PipeFlag } from "../proc/pipe/control.js"
import { OwnPipeBuffers, type OwnPipeBuffersOptions } from "../proc/pipe/own-buffers.js"
import {
  BUFFER_USE_AT,
  returnPipeBuffer,
  wantPipeBuffer,
  trackPipeBuffer,
  servesUse,
} from "../proc/pipe/reuse.js"
import {
  LAST_INCARNATION,
  RING_EPOCH_AT,
  newPipeBuffer,
  pipeLayoutOf,
  type PipeLimits,
} from "../proc/pipe/ring.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import {
  PipeController,
  PipeErrno,
  PipePublicationRegistry,
  pipeReservationBytes,
  pipeRingOffset,
  type PipeEndpoint,
  type PipeEndpointHandle,
} from "../proc/pipes.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { PipeRealm } from "./fixtures/pipe-interleave.js"
import { WorkerPipeBroker, WorkerPipeHost } from "../proc/worker-pipes.js"
import { NodeKinds } from "../core/node-kinds.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"

const ROOT = 1
const MAKER = 1
const CHILD = 2
const LIMITS = { capacity: 64, maxWriters: 4, maxReaders: 4 }
const bytes = (text: string) => new TextEncoder().encode(text)

interface Ends {
  readonly reader: PipeEndpoint
  readonly writer: PipeEndpoint
  readonly handle: PipeEndpointHandle
}

/** A program `MAKER` that reuses its pipe buffers, and the page that returns them. */
function program(options: Partial<OwnPipeBuffersOptions> = {}) {
  const registry = new PipePublicationRegistry()
  registry.registerProcess(MAKER)
  registry.registerProcess(CHILD)
  const returns = new PipeReturns()
  const retired: string[] = []
  const broker = new WorkerPipeBroker({
    returns,
    forward: { register() {}, retire: (_root, id) => void retired.push(id) },
  })
  const maker = {}
  returns.imageMapped(ROOT, maker, MAKER)
  const buffers = new OwnPipeBuffers({ registry, limit: Infinity, ...options })
  const open = (limits: PipeLimits = LIMITS): Ends => {
    const controller = new PipeController({ ...limits, registry, buffers })
    const reader = controller.retain(MAKER, PipeDirection.READ)
    const writer = controller.retain(MAKER, PipeDirection.WRITE)
    const handle = reader.handle()
    broker.attach(handle, ROOT)
    return { reader, writer, handle }
  }
  /** The process owner answers each retirement the page forwarded. */
  const ownerAnswers = () => {
    for (const id of retired.splice(0)) returns.ownerRetired(id)
  }
  const close = ({ reader, writer }: Ends) => {
    reader.close()
    writer.close()
    broker.pump()
  }
  /** Whether `pipe()` would wait for the buffer of this closed pipe. */
  const waits = ({ buffer }: PipeEndpointHandle) => wantPipeBuffer(buffer)
  return { registry, returns, broker, buffers, open, close, ownerAnswers, retired, waits }
}

/** A pipe buffer's words before its data, without what reuse advances: the use and incarnations. */
function control(buffer: SharedArrayBuffer): Uint8Array {
  const words = new Uint8Array(buffer).slice(0, pipeLayoutOf(LIMITS).recordPool.base)
  words.fill(0, BUFFER_USE_AT, BUFFER_USE_AT + Int32Array.BYTES_PER_ELEMENT)
  for (const mode of [PipeDirection.WRITE, PipeDirection.READ])
    for (let slot = 0; slot < LIMITS.maxWriters; slot++) {
      const epoch = pipeRingOffset({ ...LIMITS, mode, slot }) + RING_EPOCH_AT
      words.fill(0, epoch, epoch + BigInt64Array.BYTES_PER_ELEMENT)
    }
  return words
}

const read = (end: PipeEndpoint) => {
  const into = new Uint8Array(64)
  const result = end.tryRead([into])
  return result > 0 ? new TextDecoder().decode(into.subarray(0, result)) : result
}

describe("a program uses the buffer of a pipe it closed again", () => {
  test("once the page, the owner and the kernel dropped it", () => {
    const page = program()
    const first = page.open()
    expect(page.broker.mapForKernel(first.handle.id)).toBe(true)
    page.close(first)
    const second = page.open()
    expect(second.handle.buffer).not.toBe(first.handle.buffer)
    page.ownerAnswers()
    const third = page.open()
    expect(third.handle.buffer).not.toBe(first.handle.buffer)
    page.broker.releaseKernelPipe(first.handle.id)
    const fourth = page.open()
    expect(fourth.handle.buffer).toBe(first.handle.buffer)
    expect(fourth.handle.id).not.toBe(first.handle.id)
  })

  test("once the owner dropped it, when the kernel dropped it first", () => {
    const page = program()
    const first = page.open()
    expect(page.broker.mapForKernel(first.handle.id)).toBe(true)
    page.close(first)
    page.broker.releaseKernelPipe(first.handle.id)
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
    page.ownerAnswers()
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("a returned buffer is as blank as a new one, apart from its incarnations", () => {
    const page = program()
    const first = page.open()
    const second = first.writer.forProcess(CHILD)
    for (const writer of [first.writer, second]) writer.tryWrite([bytes("left unread")])
    expect(first.reader.tryRead([new Uint8Array(4)])).toBe(4)
    second.close()
    page.close(first)
    page.ownerAnswers()
    const { buffer } = page.buffers.acquire(LIMITS)
    expect(buffer).toBe(first.handle.buffer)
    expect(control(buffer)).toEqual(control(newPipeBuffer(LIMITS)))
  })

  test("a reused pipe does not pay for the epoll watch of the old one", () => {
    const page = program()
    const old = page.open()
    const mode = () => Atomics.load(new Int32Array(old.handle.buffer), PipeControl.WATCHED)
    new SharedPipe(old.handle).epollState(RIGHT_FD_READ)
    expect(mode()).toBe(PipeFlag.SET)
    const edges = new Int32Array(old.handle.buffer, 40, 1)
    expect(old.writer.tryWrite([bytes("ab")])).toBe(2)
    expect(old.reader.tryRead([new Uint8Array(1)], 2)).toBe(1)
    expect(Atomics.load(edges, 0)).toBe(1)
    page.close(old)
    page.ownerAnswers()
    const next = page.open()
    expect(next.handle.buffer).toBe(old.handle.buffer)
    expect(mode()).toBe(0)
    expect(Atomics.load(edges, 0)).toBe(0)
    new SharedPipe(next.handle).epollState(RIGHT_FD_READ)
    expect(mode()).toBe(PipeFlag.SET)
  })

  test("pipes closed unread leave no page taken and none shared by two writers", () => {
    const limits = { capacity: 65_536, maxWriters: 4, maxReaders: 4 }
    const half = limits.capacity / 2
    const page = program()
    let buffer: SharedArrayBuffer | undefined
    for (let round = 1; round <= 8; round++) {
      const pipe = page.open(limits)
      expect((buffer ??= pipe.handle.buffer)).toBe(pipe.handle.buffer)
      const other = pipe.writer.forProcess(CHILD)
      const into = new Uint8Array(half)
      expect(pipe.writer.tryWrite([new Uint8Array(half).fill(round)])).toBe(half)
      expect(other.tryWrite([new Uint8Array(half).fill(100 + round)])).toBe(half)
      expect(pipe.reader.tryRead([into])).toBe(half)
      expect(into.every((byte) => byte === round)).toBe(true)
      other.close()
      page.close(pipe)
      page.ownerAnswers()
    }
  })

  test("a holder's view of the old pipe reads nothing of the new one", () => {
    const page = program()
    const old = page.open()
    const { id: pipeId, pid, mode, slot, incarnation } = old.reader.handle()
    const view = new SharedPipe(old.handle).view({ pipeId, pid, mode, slot, incarnation })
    page.close(old)
    page.ownerAnswers()
    const next = page.open()
    expect(next.handle.buffer).toBe(old.handle.buffer)
    expect(next.writer.tryWrite([bytes("new")])).toBe(3)
    expect(view.tryRead([new Uint8Array(8)])).toBe(-PipeErrno.BADF)
    expect(read(next.reader)).toBe("new")
  })

  test("a reused pipe starts empty after an unread and a partly read one", () => {
    const page = program()
    const first = page.open()
    expect(first.writer.tryWrite([bytes("secret")])).toBe(6)
    expect(first.reader.tryRead([new Uint8Array(2)])).toBe(2)
    page.close(first)
    page.ownerAnswers()
    const next = page.open()
    expect(next.handle.buffer).toBe(first.handle.buffer)
    expect(read(next.reader)).toBe(-PipeErrno.AGAIN)
    expect(next.reader.readiness()).toMatchObject({ readable: false, hangup: false })
    expect(next.writer.tryWrite([bytes("new")])).toBe(3)
    expect(read(next.reader)).toBe("new")
    next.writer.close()
    expect(read(next.reader)).toBe(0)
  })

  test("an old descriptor neither reads, writes, polls nor closes the new pipe", () => {
    const page = program()
    const old = page.open()
    // A dead child's ends: nothing ever closed their lifetime cells.
    const child = old.reader.forProcess(CHILD)
    const childWriter = old.writer.forProcess(CHILD)
    page.registry.revoke(CHILD)
    page.close(old)
    page.ownerAnswers()
    const next = page.open()
    expect(next.handle.buffer).toBe(old.handle.buffer)
    expect(next.writer.tryWrite([bytes("new")])).toBe(3)
    for (const end of [old.reader, child]) {
      expect(read(end)).toBe(-PipeErrno.BADF)
      expect(end.readiness()).toMatchObject({ nbytes: 0, hangup: true })
    }
    for (const end of [old.writer, childWriter]) {
      expect(end.tryWrite([bytes("x")])).toBe(-PipeErrno.BADF)
      expect(end.readiness()).toMatchObject({ writable: false, hangup: true })
    }
    for (const end of [old.reader, child, old.writer, childWriter])
      expect(end.unreadBytes()).toBe(-PipeErrno.BADF)
    expect([next.reader.unreadBytes(), next.writer.unreadBytes()]).toEqual([3, 3])
    for (const end of [child, childWriter, old.reader, old.writer]) end.close()
    expect(next.reader.live && next.writer.live).toBe(true)
    expect(next.reader.handle().lifetime).toBe(old.reader.handle().lifetime)
    expect(read(next.reader)).toBe("new")
    expect(next.writer.tryWrite([bytes("more")])).toBe(4)
    expect(read(next.reader)).toBe("more")
  })

  test("a child can take an end of a reused pipe", () => {
    const page = program()
    const old = page.open()
    page.close(old)
    page.ownerAnswers()
    const next = page.open()
    const writer = next.writer.forProcess(CHILD)
    next.writer.close()
    expect(writer.tryWrite([bytes("child")])).toBe(5)
    writer.close()
    expect(read(next.reader)).toBe("child")
    expect(read(next.reader)).toBe(0)
  })

  test("epoll state of a reused pipe reports nothing of the old one", () => {
    const page = program()
    const old = page.open()
    old.writer.tryWrite([bytes("old")])
    page.close(old)
    page.ownerAnswers()
    const next = page.open()
    const { mask } = new SharedPipe(next.handle).epollState(RIGHT_FD_READ)
    expect(mask).toBe(0)
    expect(new SharedPipe(next.handle).epollState(RIGHT_FD_WRITE).mask).not.toBe(0)
  })
})

describe("the page returns no buffer a stopped program may still use", () => {
  test("a process that ended holds it until its Worker's stop is proven", () => {
    const page = program()
    const image = {}
    page.returns.imageMapped(ROOT, image, CHILD)
    const first = page.open()
    first.writer.forProcess(CHILD)
    first.reader.close()
    first.writer.close()
    page.registry.revoke(CHILD)
    page.broker.pump()
    page.ownerAnswers()
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
    page.returns.imageStopped(ROOT, image)
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("an image of an ended process that launches late holds it too", () => {
    const page = program()
    const first = page.open()
    page.registry.revoke(CHILD)
    page.close(first)
    const late = {}
    page.returns.imageMapped(ROOT, late, CHILD)
    page.ownerAnswers()
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
    page.returns.imageStopped(ROOT, late)
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("a live process does not hold a pipe it closed", () => {
    const page = program()
    page.returns.imageMapped(ROOT, {}, CHILD)
    const first = page.open()
    page.close(first)
    page.ownerAnswers()
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("a live process holds a pipe it was started with until its Worker's stop is proven", () => {
    const page = program()
    const image = {}
    const first = page.open()
    const child = first.writer.forProcess(CHILD)
    const descriptors = [
      { kind: NodeKinds.FILE },
      { kind: NodeKinds.PIPE, endpoint: child.handle() },
    ]
    page.returns.imageMapped(ROOT, image, CHILD, inheritedPipes(descriptors))
    page.close(first)
    child.close()
    page.broker.pump()
    page.ownerAnswers()
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
    page.returns.imageStopped(ROOT, image)
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("a write a sibling's close overtakes puts nothing in the next pipe", () => {
    const page = program()
    const first = page.open()
    page.returns.imageMapped(ROOT, {}, CHILD, new Set([first.handle.id]))
    const inherited = first.writer.forProcess(CHILD)
    const worker = new PipeRealm()
    const writer = worker.adopt(inherited)
    first.writer.close()
    let next: Ends | undefined
    worker.pause("write.reserved", () => {
      // Another thread of the child closes the descriptor, and the maker opens its next pipe.
      inherited.close()
      first.reader.close()
      page.broker.pump()
      page.ownerAnswers()
      next = page.open()
      expect(next.writer.tryWrite([bytes("new")])).toBe(3)
    })
    expect(writer.tryWrite([bytes("OLD")])).toBeLessThan(0)
    expect(worker.settled).toBe(true)
    expect(read(next!.reader)).toBe("new")
  })

  test("a closure observer that wakes after the return loads nothing from the buffer", async () => {
    const page = program()
    const first = page.open()
    const realm = new PipeRealm()
    // The loop sleeps until the test lets its turn run.
    const { promise: turn, resolve: wakeLoop } = Promise.withResolvers<"ok">()
    const asleep = { async: true, value: turn } as const
    const waitAsync = spyOn(realm.atomics, "waitAsync").mockReturnValue(asleep)
    const observer = realm.pipes.attachPipeController(first.handle, { onClosed() {} })
    expect(waitAsync).toHaveBeenCalledTimes(1)
    page.close(first)
    observer.dispose()
    page.ownerAnswers()
    const next = page.open()
    expect(next.handle.buffer).toBe(first.handle.buffer)
    const { load } = realm.atomics
    let loads = 0
    realm.atomics.load = ((view: Int32Array, index: number) => {
      if (view.buffer === first.handle.buffer) loads++
      return load(view, index)
    }) as typeof load
    wakeLoop("ok")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loads).toBe(0)
    expect(next.writer.tryWrite([bytes("new")])).toBe(3)
    expect(read(next.reader)).toBe("new")
  })

  test("a handle that arrives after the return attaches nothing", () => {
    const page = program()
    const first = page.open()
    page.close(first)
    expect(page.broker.attach(first.handle, ROOT).closed).toBe(true)
    page.ownerAnswers()
    expect(page.broker.attach(first.handle, ROOT).closed).toBe(true)
    const next = page.open()
    expect(next.handle.buffer).toBe(first.handle.buffer)
    expect(page.broker.attach(first.handle, ROOT).closed).toBe(true)
    expect(page.broker.mapForKernel(next.handle.id)).toBe(true)
    expect(page.broker.size).toBe(1)
    expect(next.writer.tryWrite([bytes("ok")])).toBe(2)
  })

  test("the kernel maps no pipe that waits for its return", () => {
    const page = program()
    const first = page.open()
    page.close(first)
    expect(page.broker.mapForKernel(first.handle.id)).toBe(false)
  })
})

describe("the list of a program's own buffers", () => {
  test("stops at its limit, and a pipe over it is never asked back", () => {
    const page = program({ limit: 2 })
    const pipes = [page.open(), page.open(), page.open()]
    for (const pipe of pipes) page.close(pipe)
    page.ownerAnswers()
    const buffers = new Set([page.open(), page.open(), page.open()].map((p) => p.handle.buffer))
    expect(buffers.has(pipes[0]!.handle.buffer)).toBe(true)
    expect(buffers.has(pipes[1]!.handle.buffer)).toBe(true)
    expect(buffers.has(pipes[2]!.handle.buffer)).toBe(false)
  })

  test("drops a buffer with a ring out of incarnations", () => {
    const page = program()
    const first = page.open()
    page.close(first)
    page.ownerAnswers()
    const epoch = pipeRingOffset({ ...LIMITS, mode: PipeDirection.READ, slot: 3 }) + RING_EPOCH_AT
    new BigInt64Array(first.handle.buffer, epoch, 1)[0] = BigInt(LAST_INCARNATION) << 8n
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
    expect(page.open().handle.buffer).not.toBe(first.handle.buffer)
  })
})

describe("a program whose quota is used up", () => {
  /** Four cells of four bytes: two for each of the ends `pipe()` returns. */
  const CELLS = 16
  const PIPE = pipeReservationBytes(LIMITS) + CELLS
  const grant = (limit: number) =>
    createSharedControlAllocator(
      { kind: "bounded", state: new SharedArrayBuffer(CONTROL_GRANT_STATE_BYTES), limit },
      () => {},
    )
  /** A wait this long makes a test that waits fail. */
  const NEVER = 60_000
  /** A quota of `pipes` pipes. */
  const quota = (pipes: number) => grant(pipes * PIPE)

  test("is refused at once while its pipes are open", () => {
    const page = program({ allocateShared: quota(1) })
    page.open()
    const started = performance.now()
    expect(() => page.open()).toThrow("byte grant exhausted")
    expect(performance.now() - started).toBeLessThan(4_000)
  })

  test("is refused when the page never returns its closed pipe", () => {
    const page = program({ allocateShared: quota(1), returnWait: 50 })
    page.close(page.open())
    expect(() => page.open()).toThrow("byte grant exhausted")
  })

  test("does not wait for a pipe that a child which runs on was started with", () => {
    const page = program({ allocateShared: quota(1), returnWait: NEVER })
    const image = {}
    const first = page.open()
    page.returns.imageMapped(ROOT, image, CHILD, new Set([first.handle.id]))
    page.close(first)
    page.ownerAnswers()
    for (let round = 0; round < 2; round++)
      expect(() => page.open()).toThrow("byte grant exhausted")
    // Its stop makes the return due, and proves it.
    page.returns.imageStopping(ROOT, image)
    expect(page.waits(first.handle)).toBe(true)
    page.returns.imageStopped(ROOT, image)
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("waits for a pipe whose child has ended, until its stop proves nothing", () => {
    const page = program({ allocateShared: quota(1), returnWait: NEVER })
    const image = {}
    const first = page.open()
    page.returns.imageMapped(ROOT, image, CHILD, new Set([first.handle.id]))
    page.registry.revoke(CHILD)
    page.close(first)
    page.ownerAnswers()
    expect(page.waits(first.handle)).toBe(true)
    page.returns.imageUnproven(ROOT, image)
    expect(() => page.open()).toThrow("byte grant exhausted")
    page.returns.imageStopped(ROOT, image)
    expect(page.open().handle.buffer).toBe(first.handle.buffer)
  })

  test("waits for a held pipe once its child has ended", () => {
    const page = program({ allocateShared: quota(1), returnWait: 1 })
    const first = page.open()
    page.returns.imageMapped(ROOT, {}, CHILD, new Set([first.handle.id]))
    page.close(first)
    page.ownerAnswers()
    page.returns.processEnded(ROOT)
    expect(page.waits(first.handle)).toBe(false)
    page.registry.collectProcess(CHILD)
    page.returns.processEnded(ROOT)
    expect(page.waits(first.handle)).toBe(true)
  })

  test("a hold wakes a maker that sleeps until the return", () => {
    const page = program({ allocateShared: quota(1), returnWait: 1 })
    const image = {}
    const first = page.open()
    page.returns.imageMapped(ROOT, image, CHILD, new Set([first.handle.id]))
    page.returns.imageStopping(ROOT, image)
    page.close(first)
    page.ownerAnswers()
    expect(() => page.open()).toThrow("byte grant exhausted")
    const asleep = page.registry.wake[0]!
    page.returns.imageUnproven(ROOT, image)
    expect(page.registry.wake[0]).toBe(asleep + 1)
  })

  test("uses the buffer of a pipe again that could not be published", () => {
    const transport = createWorkerProcessTransport()
    const registry = new PipePublicationRegistry()
    registry.registerProcess(workerProcessState(transport).pid)
    const host = new WorkerPipeHost({
      transport,
      registry,
      allocateShared: quota(1),
      pipe: LIMITS,
      reuseLimit: Infinity,
    })
    const refuse = () => {
      throw new Error("not posted")
    }
    for (let round = 0; round < 3; round++)
      expect(() => host.createPipe(refuse)).toThrow("not posted")
    expect(() => host.createPipe()).not.toThrow()
  })

  test("takes a buffer the page returns while it waits", () => {
    let checks = 0
    const page = program({
      allocateShared: quota(1),
      checkActive: () => void (++checks === 2 && page.ownerAnswers()),
      returnWait: 1_000,
    })
    const first = page.open()
    page.close(first)
    const wake = page.registry.wake
    const waker = new Worker(
      URL.createObjectURL(
        new Blob([
          `onmessage = ({ data }) => setInterval(() => { Atomics.add(data, 0, 1); Atomics.notify(data, 0) }, 5)`,
        ]),
      ),
    )
    waker.postMessage(wake)
    try {
      expect(page.open().handle.buffer).toBe(first.handle.buffer)
      expect(checks).toBe(2)
    } finally {
      waker.terminate()
    }
  })

  test("opens and closes any number of pipes on a quota of one", () => {
    const registry = new PipePublicationRegistry()
    const transport = createWorkerProcessTransport()
    const maker = workerProcessState(transport).pid
    registry.registerProcess(maker)
    const returns = new PipeReturns()
    returns.imageMapped(ROOT, {}, maker)
    const broker = new WorkerPipeBroker({
      returns,
      forward: { register() {}, retire: (_root, id) => returns.ownerRetired(id) },
    })
    const host = new WorkerPipeHost({
      transport,
      registry,
      allocateShared: quota(1),
      pipe: LIMITS,
      reuseLimit: Infinity,
      notice: (handle) => void broker.attach(handle, ROOT),
    })
    for (let round = 0; round < 100; round++) {
      const [reader, writer] = host.createPipe()
      expect(reader.fdflags | writer.fdflags).toBe(0)
      reader.fdflags = writer.fdflags = 4
      expect(writer.tryWrite([bytes(`${round}`)])).toBe(`${round}`.length)
      expect(read(reader)).toBe(`${round}`)
      reader.close()
      writer.close()
      broker.pump()
    }
  })

  test("is charged the cells of a refused pipe once", () => {
    const allocateShared = grant(PIPE - 1)
    const page = program({ allocateShared })
    for (let round = 0; round < 3; round++)
      expect(() => page.open()).toThrow("byte grant exhausted")
    expect(() => allocateShared(PIPE - 1 - CELLS)).not.toThrow()
  })

  test("ends its wait when it is killed", () => {
    const page = program({
      allocateShared: quota(1),
      checkActive: () => {
        throw new Error("killed")
      },
    })
    page.close(page.open())
    expect(() => page.open()).toThrow("killed")
  })

  test("a return wakes the sleeping maker, and no other return notifies", () => {
    const page = program({ allocateShared: quota(1), returnWait: 1 })
    const first = page.open()
    page.close(first)
    const quiet = page.registry.wake[0]!
    expect(() => page.open()).toThrow("byte grant exhausted")
    expect(page.registry.wake[0]).toBe(quiet)
    returnPipeBuffer(first.handle, page.registry.wake)
    expect(page.registry.wake[0]).toBe(quiet + 1)
    page.close(page.open())
    const before = page.registry.wake[0]!
    page.ownerAnswers()
    expect(page.registry.wake[0]).toBe(before)
  })
})

for (const enrolled of [true, false]) {
  test(`return fences an image without an inherited token when enrollment is unknown, enrolled ${enrolled}`, () => {
    const registry = enrolled ? new PipePublicationRegistry() : undefined
    registry?.registerProcess(MAKER)
    registry?.registerProcess(CHILD)
    const pipe = new PipeController({ registry })
    const handle = pipe.sharedHandle()
    trackPipeBuffer(handle.buffer)
    const image = {}
    const returns = new PipeReturns()
    returns.imageMapped(ROOT, image, CHILD)
    returns.kernelMapped(handle.id)
    pipe.retain(MAKER, PipeDirection.READ).close()
    expect(pipe.closed).toBe(true)
    pipe.dispose()
    returns.retired(ROOT, handle)
    returns.ownerRetired(handle.id)
    expect(servesUse(handle)).toBe(true)
    returns.kernelUnmapped(handle.id)
    expect(servesUse(handle)).toBe(!enrolled)
    returns.imageUnproven(ROOT, image)
    expect(returns.pending(handle.id)).toBe(!enrolled)
    returns.imageStopped(ROOT, image)
    expect(servesUse(handle)).toBe(false)
    expect(returns.pending(handle.id)).toBe(false)
  })
}
