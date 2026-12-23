import { expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID } from "../proc/identity.js"
import { Errno } from "../vfs/errno.js"
import { HeldEndpointKind } from "../vfs/kernel/endpoint-holds.js"
import { KernelEndpointHolds } from "../vfs/worker/kernel-endpoint-holds.js"
import { PageRequests } from "../vfs/worker/page-request.js"
import {
  PipeRingEventType,
  TerminalEventType,
  type KernelWorkerNotification,
} from "../vfs/worker/protocol.js"

const ENDPOINT = 7
const INSTALLER = 1

function terminalRetirement(unpinned: Promise<void>) {
  return {
    kind: HeldEndpointKind.TERMINAL,
    endpointId: ENDPOINT,
    installer: INSTALLER,
    holdId: 1n,
    pinned: true,
    unpinned,
  }
}

function pipeRetirement(pid: number) {
  return {
    kind: HeldEndpointKind.PIPE_RING,
    ring: { pipeId: "pipe", pid, slot: 0, incarnation: 1, directoryWake: false },
    installer: INSTALLER,
    direction: PipeDirection.READ,
    holdId: 1n,
    pinned: false,
    unpinned: Promise.resolve(),
  }
}

test("a retired terminal's hold goes to the page once nothing pins it", async () => {
  const events: KernelWorkerNotification[] = []
  const emit = () => (event: KernelWorkerNotification) => events.push(event)
  const holds = new KernelEndpointHolds(emit, () => true, new PageRequests(emit))
  const pin = Promise.withResolvers<void>()
  const release = holds.retire(terminalRetirement(pin.promise))
  expect(events).toEqual([])
  pin.resolve()
  await release
  expect(events).toEqual([
    { type: TerminalEventType.RELEASED, endpointId: ENDPOINT, installer: INSTALLER },
  ])
})

test("a terminal release that cannot happen reaches the page as a fault", async () => {
  const events: KernelWorkerNotification[] = []
  const emit = () => (event: KernelWorkerNotification) => events.push(event)
  const holds = new KernelEndpointHolds(emit, () => true, new PageRequests(emit))
  const failure = new Error("the pin never settled")
  await expect(holds.retire(terminalRetirement(Promise.reject(failure)))).rejects.toBe(failure)
  expect(events).toEqual([{ type: PipeRingEventType.FAULT, message: failure.message }])
})

test.each([
  ["a process's end", 4_000, 4_000],
  ["an end the kernel holds", KERNEL_FIFO_HOLDER_PID, undefined],
])("a pipe release that cannot happen names its process: %s", async (_end, holder, pid) => {
  const events: KernelWorkerNotification[] = []
  const emit = () => (event: KernelWorkerNotification) => events.push(event)
  const page = new PageRequests(emit)
  page.stop()
  const holds = new KernelEndpointHolds(emit, () => true, page)
  await expect(holds.retire(pipeRetirement(holder))).rejects.toThrow("leaked")
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ type: PipeRingEventType.FAULT })
  expect(events[0]).toHaveProperty("pid", pid)
})

test("stopping the page with a release in flight rejects it with the original error", async () => {
  const faults: string[] = []
  const emit = () => (event: KernelWorkerNotification) => {
    if (event.type === PipeRingEventType.RELEASE_END) page.stop()
    if (event.type === PipeRingEventType.FAULT) faults.push(event.message)
  }
  const page = new PageRequests(emit)
  const holds = new KernelEndpointHolds(emit, () => true, page)
  await expect(holds.retire(pipeRetirement(4_000))).rejects.toMatchObject({
    name: "PipeRingFault",
    cause: { errno: Errno.EIO, message: "The page stopped before it answered" },
  })
  expect(faults).toHaveLength(1)
  expect(faults[0]).toContain("leaked: The page stopped before it answered")
})

test("a pipe relay that fails to load once loads again for the next pipe", async () => {
  const emit = () => undefined
  const failure = new TypeError("fetch failed")
  let loads = 0
  const holds = new KernelEndpointHolds(
    emit,
    () => true,
    new PageRequests(emit),
    async () => {
      if (++loads === 1) throw failure
      return import("../vfs/worker/pipe-ring-relay.js")
    },
  )
  await expect(holds.server()).rejects.toBe(failure)
  const relay = await holds.server()
  expect(await holds.server()).toBe(relay)
  expect(loads).toBe(2)
})
