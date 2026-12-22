import { afterEach, expect, test } from "bun:test"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  SOCKET_RECEIVE_WINDOW,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import { NetNamespace } from "../browser/net/namespace.js"
import {
  NET_CANCEL_CLEAR,
  NET_DOMAIN_UNIX,
  NET_LANE_PAYLOAD_BYTES,
  NET_PROTO_DEFAULT,
  NET_TYPE_STREAM,
  NET_WORD_CANCEL,
} from "../browser/net/socket-lane-layout.js"
import { SUCCESS } from "../core/control/errno.js"
import { requestSignal, setSignalDisposition, SignalDisposition } from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { HeldDrops } from "./fixtures/held-socket-drops.js"
import {
  createNetHarness,
  type NetTestHarness,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"
import { abortPendingParks, parkWorkerCall, workerEndpoint } from "./fixtures/socket-park.js"

// A send of several frames keeps its socket open from its first bytes to its last frame, whatever
// another thread does with the descriptor. The router gives the socket back when the send ends
// between two frames, so that the peer still gets the end of the file.

/** Bounds a hang only; every wait below ends on an outcome long before it. */
const HANG_CAP_MS = 4_000
/** Enough for a frame that the page drained to be answered, before the next one can arrive. */
const REPLY_MICROTASKS = 100
/** The peer's window takes all but the last two frames. */
const SENT = SOCKET_RECEIVE_WINDOW + 2 * NET_LANE_PAYLOAD_BYTES
const IMAGE_KEY = 515

interface SendReply {
  readonly errno: number
  readonly written: number
}

afterEach(abortPendingParks)

async function until(what: string, reached: () => boolean): Promise<void> {
  const deadline = Date.now() + HANG_CAP_MS
  while (!reached()) {
    if (Date.now() > deadline) throw new Error(`never happened: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

async function socketPair(worker: SocketWorkerRig): Promise<[number, number]> {
  const pair = await worker.call<{ errno: number; fds: [number, number] }>({
    op: "socketpair",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_DEFAULT,
  })
  expect(pair.errno).toBe(SUCCESS)
  return pair.fds
}

/** Gives the other thread the socket `fd` of `worker`, so it can close the shared descriptor. */
async function shareWith(other: SocketWorkerRig, worker: SocketWorkerRig, fd: number) {
  const slot = await worker.call<{ kernelFd: number; slotIncarnation: number }>({
    op: "kernelFdOf",
    fd,
  })
  const adopted = await other.call<{ fd: number }>({
    op: "adoptSocket",
    kernelFd: slot.kernelFd,
    slotIncarnation: slot.slotIncarnation,
  })
  return adopted.fd
}

async function close(worker: SocketWorkerRig, fd: number): Promise<void> {
  expect((await worker.call<{ errno: number }>({ op: "close", fd })).errno).toBe(SUCCESS)
}

/** A thread blocked in the last but one frame of its send, and another thread of its program. */
async function blockedSend(h: NetTestHarness) {
  const worker = await h.spawnWorker({ withSignals: true, imageKey: IMAGE_KEY })
  const other = await h.spawnWorker({ siblingOf: worker.identity })
  expect(h.router.canSleep(IMAGE_KEY)).toBe(true)
  const [tx, rx] = await socketPair(worker)
  const sender = await workerEndpoint(h, worker, tx)
  const peer = await workerEndpoint(h, worker, rx)
  const otherTx = await shareWith(other, worker, tx)
  const send = await parkWorkerCall<SendReply>(worker, sender, {
    op: "send",
    fd: tx,
    data: new Uint8Array(SENT),
    flags: 0,
  })
  expect(h.router.canSleep(IMAGE_KEY)).toBe(false)
  return { worker, other, otherTx, sender, peer, send }
}

/** Reads all that the send put in the pair, and expects the end of the file after it. */
function expectEnd(peer: KernelSocketEndpoint, received: number): void {
  expect(peer.queuedBytes).toBe(received)
  peer.consumeBytes(received)
  expect(peer.peerEnded).toBe(true)
}

test("a send that a signal ends between two frames gives its socket back while a drop event is in flight", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, other, otherTx, sender, peer, send } = await blockedSend(h)
    const [unrelated] = await socketPair(other)
    await close(other, unrelated)
    // The frame goes out, and the next one meets the drop event the test holds back.
    peer.consumeBytes(NET_LANE_PAYLOAD_BYTES)
    await until("the next frame waits for the drop", () => h.router.fencedCallCount === 1)
    const { transport } = worker.signals!
    setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
    requestSignal(transport, Signal.SIGUSR1)
    const words = new Int32Array(worker.laneSab)
    await until(
      "the signal cancels the frame",
      () => Atomics.load(words, NET_WORD_CANCEL) !== NET_CANCEL_CLEAR,
    )
    drops.release()
    const sent = SENT - NET_LANE_PAYLOAD_BYTES
    expect(await send.done).toMatchObject({ errno: SUCCESS, written: sent })
    expect(sender.fdsClosed).toBe(false)
    await close(other, otherTx)
    await until("the socket closes", () => sender.fdsClosed)
    expectEnd(peer, sent - NET_LANE_PAYLOAD_BYTES)
  } finally {
    drops.release()
    await h.dispose()
  }
})

test("a send between two frames keeps a closed socket open until a fork fences its thread", async () => {
  /** Sockets whose last descriptor closed, as far as the router heard. */
  const closed: number[] = []
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      onSocketLastFdClosed: (listener) =>
        base.onSocketLastFdClosed((endpointId, sequence) => {
          listener(endpointId, sequence)
          closed.push(endpointId)
        }),
    }),
  })
  try {
    const { other, otherTx, sender, peer, send } = await blockedSend(h)
    await close(other, otherTx)
    await until("the kernel reports the close", () => closed.includes(sender.id))
    expect(sender.fdsClosed).toBe(false)
    peer.consumeBytes(NET_LANE_PAYLOAD_BYTES)
    for (let turn = 0; turn < REPLY_MICROTASKS; turn++) await Promise.resolve()
    // The thread has its reply, and the page has yet to see its next frame.
    expect(peer.queuedBytes).toBe(SOCKET_RECEIVE_WINDOW)
    expect(sender.fdsClosed).toBe(false)
    expect(h.router.canSleep(IMAGE_KEY)).toBe(false)
    await h.router.fenceForkContext(IMAGE_KEY)
    expect(h.router.canSleep(IMAGE_KEY)).toBe(false)
    expect(sender.fdsClosed).toBe(true)
    const sent = SENT - NET_LANE_PAYLOAD_BYTES
    expect(await send.done).toMatchObject({ errno: SUCCESS, written: sent })
    expectEnd(peer, SOCKET_RECEIVE_WINDOW)
  } finally {
    await h.dispose()
  }
})

test("a closed socket ends its peer once the last send that holds it is over", async () => {
  const ns = await NetNamespace.create()
  const table = new KernelSocketTable(ns)
  try {
    const pair = table.createSocketPair(NetDomain.UNIX, NetType.STREAM, NetProtocol.DEFAULT)
    if ("error" in pair) throw new Error(`no pair: ${pair.error}`)
    const [socket, peer] = pair
    const first = socket.holdForSend()
    const second = socket.holdForSend()
    table.onLastFdClosed(socket.id)
    first()
    first()
    expect([socket.fdsClosed, peer.peerEnded]).toEqual([false, false])
    second()
    expect([socket.fdsClosed, peer.peerEnded]).toEqual([true, true])
  } finally {
    table.dispose()
    ns.dispose()
  }
})
