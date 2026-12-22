import { expect, test } from "bun:test"
import { MainImageAdmissionGate } from "../browser/process-broker/sleep/admission.js"
import { SleepControl, SLEEP_CONTROL_BYTES } from "../core/control/sleep.js"
import {
  bytes,
  declareSharedMemoryPlatform,
  GroupPlan,
  SharedMemoryAdmissionError,
  SharedMemoryLedger,
  type ProcessPlan,
} from "../memory/reservations.js"
import { createWorkerProcessTransport } from "../proc/worker-client.js"
import { manualClock } from "./fixtures/manual-clock.js"

const BUDGET = bytes(512 * 1024 ** 2)
const platform = declareSharedMemoryPlatform({
  kind: "bounded",
  budgetBytes: BUDGET,
  counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
})
const plan: ProcessPlan = {
  pid: 2,
  executable: "shell",
  guest: { kind: "declared", memories: [] },
  group: GroupPlan.NONE,
  connection: true,
  controls: true,
}
const request = { attachShapes: [], sleepControl: true }
const transport = () => createWorkerProcessTransport({ capacity: 2 })
const control = () => new SleepControl(new SharedArrayBuffer(SLEEP_CONTROL_BYTES))

function fixture(target = 1) {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const time = manualClock()
  const gate = new MainImageAdmissionGate(reservations, {
    clock: time.clock,
    softAwakeShellTarget: target,
  })
  const admit = () => gate.admitBeforeAttach(transport(), plan, request)
  const fill = () => reservations.reserveBuffers([{ kind: "fixed-buffer", length: BUDGET }])
  return { ...time, reservations, gate, admit, fill }
}

test("concurrent admissions join one oldest-first wave and ignore late or wrong-token refusals", async () => {
  const { gate, pending, admit, fill } = fixture(2)
  const full = fill()
  const youngest = control()
  const oldest = control()
  const wakes: SleepControl[] = []
  for (const image of [youngest, oldest]) {
    gate.track(image, () => wakes.push(image))
    image.advertise(image === oldest ? 1n : 2n)
    gate.eligible(image)
  }
  const admissions = Promise.all([admit(), admit()])
  expect(wakes).toEqual([oldest])
  const token = oldest.requested()
  expect(token).toBeGreaterThan(0)
  gate.refused(oldest, token + 1)
  expect(oldest.clear(token)).toBe(true)
  expect(pending()).toBe(1)
  full.release()
  gate.refused(oldest, token)
  for (const launch of await admissions) launch.release()
  expect(pending()).toBe(0)
  const refilled = fill()
  const next = admit()
  expect(wakes).toEqual([oldest, youngest])
  expect(youngest.requested()).toBeGreaterThan(token)
  gate.refused(youngest, token)
  expect(youngest.requested()).toBeGreaterThan(token)
  refilled.release()
  gate.untrack(youngest)
  ;(await next).release()
  expect(youngest.requested()).toBe(0)
  gate.dispose()
})

test("pressure expires without polling and CAS never cancels a successor's request", async () => {
  const { gate, pending, advance, admit, fill } = fixture()
  const full = fill()
  const image = control()
  gate.track(image, () => {})
  image.advertise(9n)
  const admission = admit()
  const token = image.requested()
  expect(image.clear(token)).toBe(true)
  expect(image.request(token + 1)).toBe(true)
  full.release()
  advance(60_000)
  ;(await admission).release()
  expect(pending()).toBe(0)
  expect(image.requested()).toBe(token + 1)
  gate.dispose()
})

test("busy shells above the soft target never hold unrelated work or wait for the first prompt", async () => {
  const { gate, pending, admit } = fixture()
  const busy = control()
  gate.track(busy, () => {
    throw new Error("busy")
  })
  gate.eligible(busy)
  gate.track(control(), () => {
    throw new Error("booting")
  })
  const admitted = await admit()
  expect(pending()).toBe(0)
  admitted.release()
  gate.dispose()
})

test("a sleeper above the soft target is asked early while a launch with room goes straight on", async () => {
  const { gate, pending, admit } = fixture()
  const image = control()
  const asked = Promise.withResolvers<void>()
  gate.track(image, asked.resolve)
  image.advertise(6n)
  const admitted = await admit()
  await asked.promise
  expect(image.requested()).toBeGreaterThan(0)
  expect(pending()).toBe(1)
  const second = await admit()
  gate.untrack(image)
  expect(pending()).toBe(0)
  admitted.release()
  second.release()
  gate.dispose()
})

test("only real exhaustion waits for the first prompt and an unrelated release interrupts that wait", async () => {
  const { gate, reservations, pending, advance, admit, fill } = fixture()
  const booting = control()
  gate.track(booting, () => {})
  const full = fill()
  const admission = admit()
  expect(pending()).toBe(1)
  expect(reservations.snapshot().holders).toHaveLength(1)
  full.release()
  ;(await admission).release()
  expect(pending()).toBe(0)
  const fullAgain = fill()
  const timeout = admit()
  advance(60_000)
  await expect(timeout).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  gate.eligible(booting)
  await expect(admit()).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(pending()).toBe(0)
  fullAgain.release()
  gate.dispose()
})

test("128 launches arriving before any prompt share a 512 MiB ledger without a stranded waiter", async () => {
  const { gate, reservations, pending } = fixture()
  const live = new Set<() => void>()
  let evicted = 0
  let highWater = 0
  async function start(pid: number) {
    const child = transport()
    const held = await gate.admitBeforeAttach(child, { ...plan, pid }, request)
    held.attach(() => {})
    const ticket = gate
      .forLaunch(child)!
      .launch(new WebAssembly.Module(empty), ({ attachHeadroom }) => {
        attachHeadroom.consume(() => {})
        return reservations.admit({ ...plan, pid }).launched()
      })
    const image = control()
    const stop = () => {
      expect(live.delete(stop)).toBe(true)
      ticket.stopped()
      gate.untrack(image)
      gate.externalRelease()
    }
    live.add(stop)
    highWater = Math.max(highWater, live.size)
    gate.track(image, () => {
      expect(image.clear(image.requested())).toBe(true)
      evicted++
      queueMicrotask(stop)
    })
    queueMicrotask(() => {
      image.advertise(BigInt(pid))
      gate.eligible(image)
    })
  }
  const empty = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
  await Promise.all(Array.from({ length: 128 }, (_, index) => start(index + 1)))
  expect(highWater).toBe(7)
  expect(evicted + live.size).toBe(128)
  for (const stop of live) stop()
  expect(reservations.snapshot().reservedBytes).toBe(0)
  expect(pending()).toBe(0)
  gate.dispose()
})

test("wake rollbacks cannot wake each other, external releases across rollback are latched once", async () => {
  const { gate, pending } = fixture()
  const signal = new AbortController().signal
  const epoch = gate.externalCapacityEpoch
  const failedWake = async () => {
    const hold = await gate.admitBeforeAttach(transport(), plan, { ...request, wake: true })
    hold.attach(() => {})
    hold.release()
  }
  await failedWake()
  const retry = gate.waitForRetry(epoch, 0, signal)
  await failedWake()
  expect(pending()).toBe(1)
  expect(gate.externalCapacityEpoch).toBe(epoch)
  const unrelated = await gate.admitBeforeAttach(transport(), plan, request)
  unrelated.release()
  const releasedEpoch = gate.externalCapacityEpoch
  expect(releasedEpoch).toBeGreaterThan(epoch)
  unrelated.release()
  await retry
  expect(gate.externalCapacityEpoch).toBe(releasedEpoch)
  await gate.waitForRetry(epoch, 1, signal)
  expect(pending()).toBe(0)
  gate.dispose()
})

test("transient copy failures retry without exits, persistent failure backs off and death cancels", async () => {
  const { gate, pending, advance } = fixture()
  const controller = new AbortController()
  const retry = (count: number) =>
    gate.waitForRetry(gate.externalCapacityEpoch, count, controller.signal)
  for (const [index, delay] of [50, 100, 200, 400, 1_000, 1_000].entries()) {
    const next = retry(index)
    expect(pending()).toBe(1)
    advance(delay - 1)
    expect(pending()).toBe(1)
    advance(1)
    await next
    expect(pending()).toBe(0)
  }
  const cancelled = retry(0)
  controller.abort(new Error("died"))
  await expect(cancelled).rejects.toThrow("died")
  expect(pending()).toBe(0)
  const closing = gate.waitForRetry(gate.externalCapacityEpoch, 0, new AbortController().signal)
  gate.dispose()
  await expect(closing).rejects.toThrow("closed")
  expect(pending()).toBe(0)
})

test("only a final collection receipt with real capacity wakes page waiters, even across runtimes", async () => {
  let receive!: (id: number) => void
  const ids: number[] = []
  const ledger = new SharedMemoryLedger(platform, undefined, (callback) => {
    receive = callback
    return {
      register: (_value, id) => {
        ids.push(id)
      },
    }
  })
  const owner = ledger.openRuntime(platform)
  const other = ledger.openRuntime(platform)
  const gate = new MainImageAdmissionGate(owner)
  const backing = other.buffer("control", { kind: "fixed-buffer", length: bytes(16) })
  other.retainAlias(backing, structuredClone(backing), true)
  const epoch = gate.externalCapacityEpoch
  const retry = gate.waitForRetry(epoch, 1, new AbortController().signal)
  receive(ids[0]!)
  expect(gate.externalCapacityEpoch).toBe(epoch)
  receive(ids[1]!)
  await retry
  expect(gate.externalCapacityEpoch).toBe(epoch + 1)
  expect(owner.snapshot().reservedBytes).toBe(0)
  const root = other.buffer("filesystem-root", { kind: "fixed-buffer", length: bytes(4) })
  const undo = other.dataCapacity(root, bytes(4))
  undo()
  receive(ids.at(-1)!)
  expect(gate.externalCapacityEpoch).toBe(epoch + 1)
  gate.dispose()
  other.dispose()
  owner.dispose()
})

test("three oldest targets are fenced together and cancelling one waiter preserves the shared wave", async () => {
  const { gate, admit, pending, reservations, fill } = fixture()
  const full = fill()
  const order: bigint[] = []
  const images = [8n, 4n, 3n, 9n, 5n].map((since) => {
    const image = control()
    image.advertise(since)
    gate.track(image, () => order.push(since))
    return image
  })
  const cancel = new AbortController()
  const interrupted = gate.admitBeforeAttach(transport(), plan, {
    ...request,
    signal: cancel.signal,
  })
  const joined = admit()
  expect(order).toEqual([3n, 4n, 5n])
  cancel.abort(new Error("dying"))
  await expect(interrupted).rejects.toThrow("dying")
  expect(pending()).toBe(1)
  const targeted = images.filter((image) => image.requested())
  expect(targeted).toHaveLength(3)
  gate.untrack(targeted[0]!)
  gate.untrack(targeted[1]!)
  full.release()
  await Promise.resolve()
  expect(reservations.snapshot().reservedBytes).toBe(0)
  gate.untrack(targeted[2]!)
  ;(await joined).release()
  expect(pending()).toBe(0)
  gate.dispose()
})

test("a non-sleeping launch at capacity cannot strand a second request awaiting a nonexistent prompt", async () => {
  const { gate, reservations, pending, admit } = fixture()
  const busy = await gate.admitBeforeAttach(transport(), plan, { ...request, sleepControl: false })
  const remaining = reservations.reserveBuffers([
    { kind: "fixed-buffer", length: bytes(reservations.snapshot().availableBytes!) },
  ])
  await expect(admit()).rejects.toBeInstanceOf(SharedMemoryAdmissionError)
  expect(pending()).toBe(0)
  remaining.release()
  busy.release()
  gate.dispose()
})

test("idle Workers go before any sleeper is asked, and one round of them is enough", async () => {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const idle = reservations.reserveBuffers([
    { kind: "fixed-buffer", length: bytes(reservations.snapshot().availableBytes!) },
  ])
  const stopping = Promise.withResolvers<void>()
  const errors: unknown[] = []
  const gate = new MainImageAdmissionGate(reservations, {
    softAwakeShellTarget: 2,
    idleRoom(error) {
      errors.push(error)
      return stopping.promise
    },
  })
  const image = control()
  image.advertise(3n)
  gate.track(image, () => {
    throw new Error("asked a sleeper")
  })
  const admission = gate.admitBeforeAttach(transport(), plan, request)
  await Promise.resolve()
  expect(errors).toEqual([expect.any(SharedMemoryAdmissionError)])
  idle.release()
  stopping.resolve()
  ;(await admission).release()
  expect(errors).toHaveLength(1)
  gate.dispose()
})

test("failed wakes share one request to idle Workers until it settles", async () => {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const requests: ReturnType<typeof Promise.withResolvers<void>>[] = []
  const gate = new MainImageAdmissionGate(reservations, {
    idleRoom() {
      const request = Promise.withResolvers<void>()
      requests.push(request)
      return request.promise
    },
  })
  const failure = new Error("no Worker slot")
  gate.askIdle(failure)
  gate.askIdle(failure)
  expect(requests).toHaveLength(1)
  requests[0]!.reject(new Error("the Worker refused to stop"))
  await Bun.sleep(0)
  gate.askIdle(failure)
  expect(requests).toHaveLength(2)
  gate.dispose()
  requests[1]!.resolve()
  await Bun.sleep(0)
  gate.askIdle(failure)
  expect(requests).toHaveLength(2)
})

test("an admission whose process ends stops waiting for an idle Worker that never leaves", async () => {
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const idle = reservations.reserveBuffers([
    { kind: "fixed-buffer", length: bytes(reservations.snapshot().availableBytes!) },
  ])
  const gate = new MainImageAdmissionGate(reservations, { idleRoom: () => new Promise(() => {}) })
  const ended = new AbortController()
  const { signal } = ended
  const admission = gate.admitBeforeAttach(transport(), plan, { ...request, signal })
  ended.abort(new Error("process exited"))
  await expect(admission).rejects.toThrow("process exited")
  expect(gate.active).toBe(false)
  idle.release()
  gate.dispose()
})

test("disposal clears pressure tokens and rejects a waiter blocked on a teardown fence", async () => {
  const { gate, admit, pending, fill } = fixture()
  fill()
  const image = control()
  gate.track(image, () => {})
  image.advertise(24n)
  const deploying = admit()
  expect(image.requested()).toBeGreaterThan(0)
  gate.dispose()
  await expect(deploying).rejects.toThrow("closed")
  expect(image.requested()).toBe(0)
  expect(pending()).toBe(0)
})

test("native grant allocation failure drops partial headroom before requesting pressure below target", async () => {
  let failGrant = false
  const reservations = new SharedMemoryLedger(platform, {
    memory() {
      throw new Error("unused")
    },
    buffer(shape) {
      if (failGrant) {
        failGrant = false
        throw new RangeError("failed grant")
      }
      if (shape.kind !== "fixed-buffer") throw new Error("unexpected growable buffer")
      return new SharedArrayBuffer(shape.length)
    },
  }).openRuntime(platform)
  const gate = new MainImageAdmissionGate(reservations, { softAwakeShellTarget: 8 })
  const victim = reservations.admit(plan).launched()
  const before = reservations.snapshot().reservedBytes
  const image = control()
  image.advertise(1n)
  const selected = Promise.withResolvers<void>()
  gate.track(image, selected.resolve)
  failGrant = true
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  const admission = gate.admitBeforeAttach(transport(), plan, { ...request, module, wake: true })
  await selected.promise
  expect(reservations.snapshot().reservedBytes).toBe(before)
  expect(gate.externalCapacityEpoch).toBe(0)
  victim.stopped()
  gate.untrack(image)
  gate.externalRelease()
  const admitted = await admission
  admitted.release()
  expect(reservations.snapshot().reservedBytes).toBe(0)
  expect(gate.externalCapacityEpoch).toBe(1)
  gate.dispose()
})

test("an engine OOM below the soft target wakes on a real teardown, never on token consumption", async () => {
  const { gate, pending } = fixture(8)
  const image = control()
  image.advertise(12n)
  gate.track(image, () => {
    expect(image.clear(image.requested())).toBe(true)
  })
  const retry = gate.waitForRetry(gate.externalCapacityEpoch, 0, new AbortController().signal)
  expect(pending()).toBe(2)
  gate.untrack(image)
  expect(pending()).toBe(1)
  gate.externalRelease()
  await retry
  expect(pending()).toBe(0)
  gate.dispose()
})
