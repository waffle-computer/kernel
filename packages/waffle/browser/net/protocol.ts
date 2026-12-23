// Shared definitions for the networking bridge between the bun worker (guest side, NetHost) and the
// helper that does the real I/O (NetHelper: the page in the browser, a Bun worker in scripts/run.ts).
//
//   bun worker ──postMessage(NetRequest)──▶ helper      requests: fetch, close, ack, listen, write
//   bun worker ◀──SharedArrayBuffer ring──── helper      events: head, data, end, error, conn
//
// The bun worker is blocked inside synchronous wasm calls, so it can never receive a message event
// while it runs: everything flowing towards it goes through the ring (see ring.ts), and `poll` sleeps
// on the ring with Atomics.wait. Sending works fine from a blocked thread, so requests use postMessage.
import type { IpFamily } from "./net-constants.js"

export interface PeerAddr {
  address: string
  port: number
  family: IpFamily
}
