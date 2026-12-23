// A MSG_WAITALL receive that takes several lane frames returns the bytes it has when the peer resets
// the connection. Linux's tcp_recvmsg then leaves the error for the next call, and
// unix_stream_read_generic takes it without reporting it.
import { afterEach, expect, test } from "bun:test"
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_LANE_PAYLOAD_BYTES,
  NET_MSG_WAITALL,
  NET_SO_ERROR,
  NET_SOL_SOCKET,
  NET_TYPE_STREAM,
  type WireSockAddr,
} from "../browser/net/socket-lane-layout.js"
import { encodeWireSockAddr } from "../browser/net/wire-sock-addr.js"
import { ECONNRESET, SUCCESS } from "../core/control/errno.js"
import { createNetHarness, type SocketWorkerRig } from "./fixtures/n1-socket-harness.js"
import type { SocketWorkerCommandBody } from "./fixtures/n1-socket-worker.js"
import {
  abortPendingParks,
  ParkObservers,
  sendAndWaitParked,
  workerEndpoint,
} from "./fixtures/socket-park.js"

/** What the first frame takes; the second waits for one more byte. */
const SENT = NET_LANE_PAYLOAD_BYTES
const LEN = SENT + 1
/** WASI's flag of the same name. */
const RECV_WAITALL = 2
/** The first frame's tracker, then the parked second frame's observers. */
const SECOND_FRAME = ParkObservers.WAIT + ParkObservers.WAITALL

afterEach(abortPendingParks)

const tcp: WireSockAddr = { domain: 1, address: "127.0.0.1", port: 0 }
const unix: WireSockAddr = { domain: 3, path: "\0receive-error" }

/** Runs a command that must succeed. */
async function ok<Reply>(worker: SocketWorkerRig, command: SocketWorkerCommandBody) {
  const reply = await worker.call<Reply & { errno: number }>(command)
  expect(reply.errno).toBe(SUCCESS)
  return reply
}

/** A connection whose two ends belong to different Workers. */
async function connection(
  reader: SocketWorkerRig,
  peer: SocketWorkerRig,
  domain: number,
  at: WireSockAddr,
) {
  const open = { op: "socket", domain, type: NET_TYPE_STREAM, protocol: 0 } as const
  const listener = (await ok<{ fd: number }>(peer, open)).fd
  await ok(peer, { op: "bind", fd: listener, addr: encodeWireSockAddr(at)! })
  await ok(peer, { op: "listen", fd: listener, backlog: 1 })
  const name = { op: "getsockname", fd: listener, bufLen: 128 } as const
  const { addr } = await ok<{ addr: Uint8Array }>(peer, name)
  const readerFd = (await ok<{ fd: number }>(reader, open)).fd
  await ok(reader, { op: "connect", fd: readerFd, addr })
  const accept = { op: "accept4", fd: listener, flags: 0, omitAddr: true } as const
  const peerFd = (await ok<{ fd: number }>(peer, accept)).fd
  return { readerFd, peerFd }
}

const receives: readonly [string, (fd: number) => SocketWorkerCommandBody][] = [
  ["recv", (fd) => ({ op: "recv", fd, len: LEN, flags: NET_MSG_WAITALL })],
  ["recvfrom", (fd) => ({ op: "recvfrom", fd, len: LEN, flags: NET_MSG_WAITALL })],
  ["recvmsg", (fd) => ({ op: "recvmsg", fd, len: LEN, flags: NET_MSG_WAITALL, capacity: 0 })],
  ["sock_recv", (fd) => ({ op: "wasiSockRecv", fd, len: LEN, flags: RECV_WAITALL })],
]

test.each([
  ["TCP", NET_DOMAIN_INET4, tcp, ECONNRESET],
  ["Unix", NET_DOMAIN_UNIX, unix, SUCCESS],
] as const)(
  "a reset in the second frame of a %s receive leaves what Linux does in SO_ERROR",
  async (_name, domain, at, left) => {
    const h = await createNetHarness()
    try {
      const reader = await h.spawnWorker({ memoryPages: 4 })
      const peer = await h.spawnWorker({ memoryPages: 4 })
      for (const [name, receive] of receives) {
        const { readerFd, peerFd } = await connection(reader, peer, domain, {
          ...at,
          ...("path" in at ? { path: `${at.path}-${name}` } : {}),
        })
        // The peer never reads this byte, so its close resets the connection.
        await ok(reader, { op: "send", fd: readerFd, data: new Uint8Array(1), flags: 0 })
        await ok(peer, { op: "send", fd: peerFd, data: new Uint8Array(SENT), flags: 0 })
        const endpoint = await workerEndpoint(h, reader, readerFd)
        const { done } = await sendAndWaitParked(endpoint, SECOND_FRAME, () => ({
          done: reader.call<{ errno: number; data: Uint8Array }>(receive(readerFd)),
        }))
        await ok(peer, { op: "close", fd: peerFd })
        const { errno, data } = await done
        const pending: number[] = []
        for (const optname of [NET_SO_ERROR, NET_SO_ERROR]) {
          const option = { fd: readerFd, level: NET_SOL_SOCKET, optname, bufLen: 4 }
          const { value } = await ok<{ value: Uint8Array }>(reader, { op: "getsockopt", ...option })
          pending.push(value[0]!)
        }
        const count = data.length
        expect({ name, errno, count, pending }).toEqual({
          name,
          errno: SUCCESS,
          count: SENT,
          pending: [left, SUCCESS],
        })
      }
    } finally {
      await h.dispose()
    }
  },
)
