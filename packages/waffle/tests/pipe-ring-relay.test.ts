import { CellEventType, PipeRingEventType, type KernelEventSink } from "../vfs/worker/protocol.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import { expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipeController, type PipeReservation, type PipeSharedHandle } from "../proc/pipes.js"
import { HeldEndpointKind, type PipeEndRetirement } from "../vfs/kernel/endpoint-holds.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { EndpointIoOp, EndpointReadiness } from "../vfs/transport/lane-layout.js"
import {
  PipeRingRelay,
  type InstalledPipeTarget,
  type PipeRelayTarget,
} from "../vfs/worker/pipe-ring-relay.js"

const PID = 1
/** The installer of the pipe's own root, which the page serves. */
const OWN_INSTALLER = 1
/** An installer of another root, which the page refuses. */
const FOREIGN_INSTALLER = 2

/** A page that serves `handle` only to `OWN_INSTALLER`, recording every map it is asked for. */
function rootCheckingSource(
  handle: PipeSharedHandle,
  releaseEnd: (reservation: PipeReservation) => void = () => {},
) {
  const maps: number[] = []
  const unmaps: string[] = []
  return {
    maps,
    unmaps,
    source: {
      map(pipeId: string, installer: number) {
        maps.push(installer)
        const served = pipeId === handle.id && installer === OWN_INSTALLER
        return Promise.resolve(served ? handle : undefined)
      },
      async release(reservation: PipeReservation, installer: number): Promise<true | undefined> {
        if (reservation.pipeId !== handle.id) return undefined
        if (installer !== OWN_INSTALLER)
          throw new VfsErrnoError(Errno.ENOTSUP, "The pipe belongs to another root")
        releaseEnd(reservation)
        return true
      },
      unmap(pipeId: string) {
        unmaps.push(pipeId)
      },
    },
  }
}

function writerTarget(
  controller: PipeController,
  user: bigint,
  installer: number,
): InstalledPipeTarget {
  const end = controller.retain(PID, PipeDirection.WRITE).handle()
  return {
    ring: {
      pipeId: end.id,
      pid: end.pid,
      slot: end.slot,
      incarnation: end.incarnation,
      directoryWake: false,
    },
    direction: PipeDirection.WRITE,
    user,
    installer,
  }
}

function poll(relay: PipeRingRelay, target: PipeRelayTarget) {
  return relay.serve(target, EndpointIoOp.POLL, new Uint8Array(), 0, new Uint8Array())
}

test("a refused map is not kept, so the pipe's own root still maps it afterwards", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    // An open reader leaves the pipe writable.
    controller.retain(PID, PipeDirection.READ)
    const page = rootCheckingSource(controller.sharedHandle())
    const relay = new PipeRingRelay(page.source)
    const foreign = writerTarget(controller, 1n, FOREIGN_INSTALLER)
    const own = writerTarget(controller, 2n, OWN_INSTALLER)

    // Another root's description names the pipe first and is refused.
    await expect(poll(relay, foreign)).rejects.toMatchObject({ errno: Errno.ENOTSUP })
    expect(relay.mapped).toBe(0)

    // The pipe's own root asks again and is served, rather than finding the refusal.
    const reply = await poll(relay, own)
    expect(reply.res & BigInt(EndpointReadiness.WRITABLE)).toBe(BigInt(EndpointReadiness.WRITABLE))
    expect(page.maps).toEqual([FOREIGN_INSTALLER, OWN_INSTALLER])
    expect(relay.mapped).toBe(1)

    // The refused description held no share of the mapping: the served one's end unmaps it.
    relay.ended(foreign.user)
    expect(page.unmaps).toEqual([])
    relay.ended(own.user)
    expect(page.unmaps).toEqual([controller.sharedHandle().id])
  } finally {
    controller.dispose()
  }
})

/** A page that answers one map only when told to. */
function lateSource(handle: PipeSharedHandle) {
  const answer = Promise.withResolvers<void>()
  const source = {
    map: () => answer.promise.then(() => handle),
    release: async () => undefined,
    unmap() {},
  }
  return { source, answer: () => answer.resolve() }
}

/** The kernel unmaps a pipe when its last hold ends. Its buffer may then serve another pipe. */
const lateUses: readonly {
  readonly use: string
  run(relay: PipeRingRelay, target: InstalledPipeTarget): Promise<unknown>
}[] = [
  { use: "serves no transfer", run: poll },
  {
    use: "reserves nothing",
    run: (relay, { user, ...source }) => relay.reserve(source, PID, user),
  },
  // The kernel maps the pipe for a release only while a call still uses the end.
  {
    use: "releases nothing",
    run: (relay, { user, ...source }) =>
      relay.retire({
        ...source,
        kind: HeldEndpointKind.PIPE_RING,
        holdId: user,
        pinned: true,
        unpinned: Promise.resolve(),
      }),
  },
]
for (const { use, run } of lateUses) {
  test(`a hold that ended while its pipe was being mapped ${use}`, async () => {
    const controller = new PipeController({ capacity: 8 })
    try {
      const page = lateSource(controller.sharedHandle())
      const relay = new PipeRingRelay(page.source)
      const target = writerTarget(controller, 1n, OWN_INSTALLER)
      const words = () => new Uint8Array(controller.sharedHandle().buffer.slice(0))
      const before = words()
      const result = run(relay, target)
      relay.ended(target.user)
      page.answer()
      await expect(result).rejects.toThrow("not served to the kernel")
      expect(words()).toEqual(before)
    } finally {
      controller.dispose()
    }
  })
}

test("descriptions that name a mapped pipe share its mapping without another map", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const page = rootCheckingSource(controller.sharedHandle())
    const relay = new PipeRingRelay(page.source)
    const first = writerTarget(controller, 1n, OWN_INSTALLER)
    const second = writerTarget(controller, 2n, FOREIGN_INSTALLER)
    await poll(relay, first)
    // The page checks each map, not each description: this one reuses the mapping.
    await poll(relay, second)
    expect(page.maps).toEqual([OWN_INSTALLER])
    relay.ended(first.user)
    expect(page.unmaps).toEqual([])
    relay.ended(second.user)
    expect(page.unmaps).toEqual([controller.sharedHandle().id])
  } finally {
    controller.dispose()
  }
})

/** The kernel's release of a write end of `controller`, installed by `installer`. */
function retirement(
  controller: PipeController,
  holdId: bigint,
  pin: { readonly pinned: boolean; readonly unpinned: Promise<void> },
  installer = OWN_INSTALLER,
): PipeEndRetirement {
  const { ring, direction } = writerTarget(controller, holdId, installer)
  return { kind: HeldEndpointKind.PIPE_RING, ring, direction, holdId, installer, ...pin }
}
const UNPINNED = { pinned: false, unpinned: Promise.resolve() }

test("the page releases the end of a pipe the kernel does not map", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const reader = controller.retain(PID, PipeDirection.READ)
    const released: PipeReservation[] = []
    const page = rootCheckingSource(controller.sharedHandle(), (reservation) => {
      released.push(reservation)
      controller.release(reservation)
    })
    const relay = new PipeRingRelay(page.source)
    await relay.retire(retirement(controller, 1n, UNPINNED))
    expect(released.length).toBe(1)
    expect(reader.tryRead([new Uint8Array(1)])).toBe(0)
    expect(page.maps).toEqual([])
    expect(relay.mapped).toBe(0)
  } finally {
    controller.dispose()
  }
})

test("an end of a pipe the page does not serve leaks, which the caller reports", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const relay = new PipeRingRelay(rootCheckingSource(controller.sharedHandle()).source)
    const foreign = retirement(controller, 1n, UNPINNED, FOREIGN_INSTALLER)
    await expect(relay.retire(foreign)).rejects.toMatchObject({
      name: "PipeRingFault",
      cause: { errno: Errno.ENOTSUP },
      message: expect.stringContaining("leaked: The pipe belongs to another root"),
    })
  } finally {
    controller.dispose()
  }
})

test("an end in use maps its pipe at once, so its release outlives the page's service", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const reader = controller.retain(PID, PipeDirection.READ)
    const page = rootCheckingSource(controller.sharedHandle())
    const relay = new PipeRingRelay(page.source)
    const { promise: unpinned, resolve } = Promise.withResolvers<void>()
    const released = relay.retire(retirement(controller, 1n, { pinned: true, unpinned }))
    expect(page.maps).toEqual([OWN_INSTALLER])
    page.source.release = () => Promise.reject(new Error("the page stopped serving"))
    expect(reader.tryRead([new Uint8Array(1)])).toBeLessThan(0)
    resolve()
    await released
    expect(reader.tryRead([new Uint8Array(1)])).toBe(0)
    expect(page.unmaps).toEqual([controller.sharedHandle().id])
  } finally {
    controller.dispose()
  }
})

test("a release on a pipe the kernel maps uses that mapping", async () => {
  const controller = new PipeController({ capacity: 8 })
  try {
    const reader = controller.retain(PID, PipeDirection.READ)
    const page = rootCheckingSource(controller.sharedHandle(), () => {
      throw new Error("the page was asked")
    })
    const relay = new PipeRingRelay(page.source)
    const used = writerTarget(controller, 1n, OWN_INSTALLER)
    await poll(relay, used)
    await relay.retire(retirement(controller, 2n, UNPINNED))
    expect(page.maps).toEqual([OWN_INSTALLER])
    // The other writer still holds the pipe open and mapped.
    expect(reader.tryRead([new Uint8Array(1)])).toBeLessThan(0)
    expect(relay.mapped).toBe(1)
  } finally {
    controller.dispose()
  }
})

test("failed page answers refuse FIFO creation and let a later hold remap the same pipe", async () => {
  const pipe = new PipeController({ capacity: 8 })
  const unmapped: string[] = []
  let maps = 0
  const emit: KernelEventSink = (event) => {
    if (event.type === PipeRingEventType.RELEASED) unmapped.push(event.pipeId)
    if (event.type === PipeRingEventType.REQUEST && ++maps > 1) {
      page.answered(event.request, { ok: true, value: pipe.sharedHandle() })
      return
    }
    if ("request" in event && event.request !== undefined)
      page.answered(event.request, { ok: false, error: { message: "page refused" } })
  }
  const page = new PageRequests(() => emit)
  const holds = new KernelEndpointHolds(
    () => emit,
    () => true,
    page,
  )
  holds.serve()
  try {
    expect(await holds.fifoPipes()!.create(PID, 1n)).toBeUndefined()
    expect(
      await page.ask((request) => ({
        type: CellEventType.REQUEST,
        cellId: "lost",
        installer: PID,
        request,
      })),
    ).toBeUndefined()
    const relay = await holds.server()
    await expect(poll(relay, writerTarget(pipe, 2n, OWN_INSTALLER))).rejects.toMatchObject({
      errno: Errno.ENOTSUP,
    })
    expect(relay.mapped).toBe(0)
    holds.ended(2n)
    expect(unmapped).toEqual([])
    await poll(relay, writerTarget(pipe, 3n, OWN_INSTALLER))
    expect(maps).toBe(2)
    holds.ended(3n)
    expect(unmapped).toEqual([pipe.sharedHandle().id])
  } finally {
    page.stop()
    pipe.dispose()
  }
})

test("idle pipe watch/unwatch 100 times leaves zero parked Atomics.waitAsync waiters and zero mappings", async () => {
  const controller = new PipeController({ capacity: 64, relay: "manual" })
  const handle = controller.sharedHandle()
  const page = rootCheckingSource(handle)
  const relay = new PipeRingRelay(page.source)
  const reader = controller.retain(PID, PipeDirection.READ)
  const readEnd = reader.handle()
  const target: PipeRelayTarget = {
    ring: {
      pipeId: readEnd.id,
      pid: readEnd.pid,
      slot: readEnd.slot,
      incarnation: readEnd.incarnation,
      directoryWake: false,
    },
    direction: PipeDirection.READ,
    user: 1n,
    installer: OWN_INSTALLER,
  }
  try {
    for (let i = 1; i <= 100; i++) {
      const ok = await relay.watchPipeEpoll(BigInt(i), [target], () => {})
      expect(ok).toBe(true)
      relay.unwatchPipeEpoll(BigInt(i))
    }
    // Allow the retired wake pump's microtask to settle after `notify(pump.wake)`.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(relay.mapped).toBe(0)
    expect(Atomics.notify(handle.wake, 0)).toBe(0)
  } finally {
    reader.close()
    controller.dispose()
  }
})

function withHangCap<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

test("unrelated notification on a shared wake word causes zero feedback wakes; a real write wakes with POLLIN", async () => {
  const sharedWake = new Int32Array(new SharedArrayBuffer(4))
  const controller = new PipeController({ capacity: 64, wake: sharedWake, relay: "manual" })
  const handle = controller.sharedHandle()
  const page = rootCheckingSource(handle)
  const relay = new PipeRingRelay(page.source)
  const reader = controller.retain(PID, PipeDirection.READ)
  const writer = controller.retain(PID, PipeDirection.WRITE)
  const readEnd = reader.handle()
  const target: PipeRelayTarget = {
    ring: {
      pipeId: readEnd.id,
      pid: readEnd.pid,
      slot: readEnd.slot,
      incarnation: readEnd.incarnation,
      directoryWake: true,
    },
    direction: PipeDirection.READ,
    user: 1n,
    installer: OWN_INSTALLER,
  }
  const masks: number[] = []
  let scanCount = 0
  let scanWaiter: ReturnType<typeof Promise.withResolvers<void>> | undefined
  const wakeWaiter = Promise.withResolvers<number>()
  try {
    const ok = await relay.watchPipeEpoll(
      10n,
      [target],
      (mask) => {
        masks.push(mask)
        wakeWaiter.resolve(mask)
        // Simulate mixed-poll watchKick notifying the same shared wake word on every wake.
        Atomics.add(sharedWake, 0, 1)
        Atomics.notify(sharedWake, 0)
      },
      () => {
        scanCount++
        scanWaiter?.resolve()
        return false
      },
    )
    expect(ok).toBe(true)

    // Unrelated directory wake while the watched pipe is still empty -> pump scans once, zero wakes!
    const scansBefore = scanCount
    scanWaiter = Promise.withResolvers<void>()
    Atomics.add(sharedWake, 0, 1)
    Atomics.notify(sharedWake, 0)
    await withHangCap(scanWaiter.promise, "unrelated shared wake pump scan")
    expect(scanCount).toBe(scansBefore + 1)
    expect(masks).toEqual([])

    // Real 1-byte write -> MUST deliver exactly 1 wake carrying POLLIN, with no feedback loop!
    const scansBeforeWrite = scanCount
    expect(writer.tryWrite([new Uint8Array([42])])).toBe(1)
    expect(await withHangCap(wakeWaiter.promise, "real write POLLIN wake")).toBe(PollEvent.POLLIN)
    // The callback itself bumped sharedWake once; observe that follow-up scan sees unchanged state.
    if (scanCount < scansBeforeWrite + 2) {
      scanWaiter = Promise.withResolvers<void>()
      await withHangCap(scanWaiter.promise, "post-callback unchanged pump scan")
    }
    expect(masks).toEqual([PollEvent.POLLIN])
  } finally {
    relay.unwatchPipeEpoll(10n)
    reader.close()
    writer.close()
    controller.dispose()
  }
})

test("shared WakePump does not sleep through a concurrent write arriving during another subscriber's callback", async () => {
  const sharedWake = new Int32Array(new SharedArrayBuffer(4))
  const ctrlA = new PipeController({ capacity: 64, wake: sharedWake, relay: "manual" })
  const ctrlB = new PipeController({ capacity: 64, wake: sharedWake, relay: "manual" })
  const handleA = ctrlA.sharedHandle()
  const handleB = ctrlB.sharedHandle()
  const handles = new Map([
    [handleA.id, handleA],
    [handleB.id, handleB],
  ])
  const relay = new PipeRingRelay({
    map: async (pipeId) => handles.get(pipeId),
    release: () => Promise.resolve(undefined),
    unmap: () => {},
  })
  const readerA = ctrlA.retain(PID, PipeDirection.READ)
  const writerA = ctrlA.retain(PID, PipeDirection.WRITE)
  const readerB = ctrlB.retain(PID, PipeDirection.READ)
  const writerB = ctrlB.retain(PID, PipeDirection.WRITE)
  const endA = readerA.handle()
  const endB = readerB.handle()
  const targetA: PipeRelayTarget = {
    ring: {
      pipeId: endA.id,
      pid: endA.pid,
      slot: endA.slot,
      incarnation: endA.incarnation,
      directoryWake: true,
    },
    direction: PipeDirection.READ,
    user: 1n,
    installer: OWN_INSTALLER,
  }
  const targetB: PipeRelayTarget = {
    ring: {
      pipeId: endB.id,
      pid: endB.pid,
      slot: endB.slot,
      incarnation: endB.incarnation,
      directoryWake: true,
    },
    direction: PipeDirection.READ,
    user: 2n,
    installer: OWN_INSTALLER,
  }
  const wokeA = Promise.withResolvers<number>()
  const wokeB = Promise.withResolvers<number>()
  try {
    // Register A first, then B, on the same shared wake word.
    expect(await relay.watchPipeEpoll(100n, [targetA], (mask) => wokeA.resolve(mask))).toBe(true)
    expect(
      await relay.watchPipeEpoll(101n, [targetB], (mask) => {
        wokeB.resolve(mask)
        // Write to A inside B's callback (after the pump already scanned A in this pass!).
        // Pre-scan seq capture ensures the next waitAsync returns "not-equal" and delivers A immediately.
        expect(writerA.tryWrite([new Uint8Array([99])])).toBe(1)
      }),
    ).toBe(true)

    expect(writerB.tryWrite([new Uint8Array([7])])).toBe(1)
    expect(await withHangCap(wokeB.promise, "subscriber B wake")).toBe(PollEvent.POLLIN)
    expect(await withHangCap(wokeA.promise, "concurrent subscriber A wake")).toBe(PollEvent.POLLIN)
  } finally {
    relay.unwatchPipeEpoll(100n)
    relay.unwatchPipeEpoll(101n)
    readerA.close()
    writerA.close()
    readerB.close()
    writerB.close()
    ctrlA.dispose()
    ctrlB.dispose()
  }
})
