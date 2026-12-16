import { CellEventType, PipeRingEventType, type KernelEventSink } from "../vfs/worker/protocol.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import { expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipeController, type PipeSharedHandle } from "../proc/pipes.js"
import { Errno } from "../vfs/errno.js"
import { EndpointIoOp, EndpointReadiness } from "../vfs/transport/lane-layout.js"
import { PipeRingRelay, type PipeRelayTarget } from "../vfs/worker/pipe-ring-relay.js"

const PID = 1
/** The installer of the pipe's own root, which the page serves. */
const OWN_INSTALLER = 1
/** An installer of another root, which the page refuses. */
const FOREIGN_INSTALLER = 2

/** A page that serves `handle` only to `OWN_INSTALLER`, recording every map it is asked for. */
function rootCheckingSource(handle: PipeSharedHandle) {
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
): PipeRelayTarget {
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

test("unrelated notification on a shared wake word causes zero feedback wakes; a real write wakes with POLLIN", async () => {
  const sharedWake = new Int32Array(new SharedArrayBuffer(4))
  const controller = new PipeController({ capacity: 64, wake: sharedWake })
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
  try {
    const ok = await relay.watchPipeEpoll(10n, [target], (mask) => {
      masks.push(mask)
      // Simulate mixed-poll watchKick notifying the same shared wake word on every wake.
      Atomics.add(sharedWake, 0, 1)
      Atomics.notify(sharedWake, 0)
    })
    expect(ok).toBe(true)

    // Unrelated directory wake while the watched pipe is still empty -> MUST NOT wake or loop!
    Atomics.add(sharedWake, 0, 1)
    Atomics.notify(sharedWake, 0)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(masks).toEqual([])

    // Real 1-byte write -> MUST deliver exactly 1 wake carrying POLLIN (and still no feedback loop)!
    expect(writer.tryWrite([new Uint8Array([42])])).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(masks).toEqual([PollEvent.POLLIN])
  } finally {
    relay.unwatchPipeEpoll(10n)
    reader.close()
    writer.close()
    controller.dispose()
  }
})
