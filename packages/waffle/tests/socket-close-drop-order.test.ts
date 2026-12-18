import { expect, test } from "bun:test"
import {
  NET_DOMAIN_UNIX,
  NET_MSG_DONTWAIT,
  NET_MSG_NOSIGNAL,
  NET_PROTO_DEFAULT,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import { ECANCELED, EPIPE, SUCCESS } from "../core/control/errno.js"
import { HeldDrops, settledOrFenced } from "./fixtures/held-socket-drops.js"
import { createNetHarness, type NetTestHarness } from "./fixtures/n1-socket-harness.js"

/** A socketpair end whose peer the guest has closed. */
async function closedPeer(h: NetTestHarness) {
  const worker = await h.spawnWorker()
  const pair = await worker.call<{ errno: number; fds: [number, number] }>({
    op: "socketpair",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_DEFAULT,
  })
  expect(pair.errno).toBe(SUCCESS)
  const [kept, closed] = pair.fds
  const closing = await worker.call<{ errno: number }>({ op: "close", fd: closed })
  expect(closing.errno).toBe(SUCCESS)
  return { worker, kept }
}

test("a send after closing the peer of a socketpair fails EPIPE while the drop event is still in flight", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    const sending = worker.call<{ errno: number; sigpipeCount: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    await settledOrFenced(h, sending)
    drops.release()
    const sent = await sending
    expect(sent.errno).toBe(EPIPE)
    expect(sent.sigpipeCount).toBe(0)
  } finally {
    drops.release()
    await h.dispose()
  }
})

test("a nonblocking recv after closing the peer of a socketpair reads end of file while the drop event is still in flight", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    const receiving = worker.call<{ errno: number; read: number }>({
      op: "recv",
      fd: kept,
      len: 1,
      flags: NET_MSG_DONTWAIT,
    })
    await settledOrFenced(h, receiving)
    drops.release()
    const received = await receiving
    expect(received.errno).toBe(SUCCESS)
    expect(received.read).toBe(0)
  } finally {
    drops.release()
    await h.dispose()
  }
})

test("a call held for a drop that never arrives fails ECANCELED once the kernel stops", async () => {
  const drops = new HeldDrops()
  const h = await createNetHarness({ wrapBridge: (base) => drops.wrap(base) })
  try {
    const { worker, kept } = await closedPeer(h)
    drops.lose()
    const sending = worker.call<{ errno: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    await settledOrFenced(h, sending)
    expect(h.router.fencedCallCount).toBe(1)
    drops.stopKernel()
    expect((await sending).errno).toBe(ECANCELED)
    // A later call that would wait for the lost drop fails at once too.
    const again = await worker.call<{ errno: number }>({
      op: "send",
      fd: kept,
      data: new Uint8Array([0x78]),
      flags: NET_MSG_NOSIGNAL,
    })
    expect(again.errno).toBe(ECANCELED)
  } finally {
    await h.dispose()
  }
})
