// One bound UDP port of the virtual namespace: its receive buffer of whole records.
import type { IpFamily } from "./net-constants.js"
import { ownBytes, tryAllocate, type AllocateBytes } from "./loopback-socket.js"
import type { NetworkEgress } from "./outbound.js"
import type { PeerAddr } from "./protocol.js"
import { runAll } from "./run-all.js"

/** What became of one queued datagram. */
export const DatagramDelivery = {
  /** The receiver had no room, or the page no memory: the whole record is gone, as UDP drops it. */
  Dropped: 0,
  Queued: 1,
  /** Queued into an empty queue: the receiver turned readable. */
  First: 2,
} as const
export type DatagramDelivery = (typeof DatagramDelivery)[keyof typeof DatagramDelivery]

/** Records one receive queue holds, whatever their sizes. */
const RECORDS = 256
/** Bytes a record is charged besides its payload, and the least it is charged. */
const RECORD_HEADER = 24
const RECORD_CHARGE = 64
/** Default receive buffer in bytes (Linux `net.core.rmem_default`), and the most one may be. */
const DEFAULT_RECEIVE = 212_992
const RECEIVE_MAX = 1 << 20
/** Largest payload of one record: an IPv6 UDP datagram without jumbograms. */
const PAYLOAD_MAX = 65_527

/** The engine's own copy of an address: later changes to the caller's object do not reach it. */
const ownAddress = ({ address, family, port }: PeerAddr): PeerAddr =>
  Object.freeze({ address, family, port })

/**
 * The engine's own view of a datagram. Throws for one whose buffer was transferred or shrunk away:
 * that has no length either, but is not the empty datagram its sender meant.
 */
function ownDatagram(bytes: Uint8Array): Uint8Array {
  const own = ownBytes(bytes)
  return own.length > 0 ? own : new Uint8Array(bytes)
}

const charge = (length: number) => Math.max(RECORD_HEADER + length, RECORD_CHARGE)

/** The bound socket's side of its port. */
export interface DatagramReceiver {
  /** The source it sees for `family` traffic from `port`, or undefined when it refuses it. */
  sourceFor(family: IpFamily, port: number): PeerAddr | undefined
  /** The first record arrived in an empty queue. */
  readable(): void
  /**
   * A kernel service's port takes each datagram itself instead of queueing it, with the sending
   * socket's binding and the egress record its process held at the send.
   */
  serve?(
    source: PeerAddr,
    bytes: Uint8Array,
    binding: DatagramPort,
    egress: NetworkEgress | undefined,
  ): void
}

/** A queued record's payload length and the source its receiver sees, which nobody can change. */
export interface DatagramHead {
  readonly length: number
  readonly source: PeerAddr
}

interface DatagramRecord {
  readonly source: PeerAddr
  readonly bytes: Uint8Array
}

export class DatagramPort {
  private closed = false
  private readonly closeWatchers = new Set<() => void>()
  private readonly records: DatagramRecord[] = []
  private charged = 0
  private receiveBuffer = DEFAULT_RECEIVE

  constructor(
    /** The bound address, wildcard included, with its port. */
    readonly local: PeerAddr,
    private readonly receiver: DatagramReceiver,
    private readonly release: () => void,
    private readonly allocate: AllocateBytes,
  ) {}

  get live(): boolean {
    return !this.closed
  }

  /** Receive buffer in bytes; records already queued stay. */
  limit(bytes: number): void {
    this.receiveBuffer = Math.min(bytes, RECEIVE_MAX)
  }

  /**
   * Queue one datagram of `family` traffic from loopback port `port`, or drop it whole when the
   * receiver is full. Undefined when no socket here accepts it, the case ICMP reports as refused.
   * `from` and `egress` are the sending socket's binding and its process's record; a kernel
   * service's port hands the datagram to the service with them.
   */
  deliver(
    family: IpFamily,
    port: number,
    bytes: Uint8Array,
    from?: DatagramPort,
    egress?: NetworkEgress,
  ): DatagramDelivery | undefined {
    const own = ownDatagram(bytes)
    if (this.closed) return undefined
    const { receiver } = this
    const seen = receiver.sourceFor(family, port)
    const source = seen && ownAddress(seen)
    const { serve } = receiver
    // That was the caller's and the receiver's own code, which may have closed this port.
    if (!source || this.closed) return undefined
    if (!serve) return this.enqueue(source, own)
    if (!from) return DatagramDelivery.Dropped
    serve.call(receiver, source, own, from, egress)
    return DatagramDelivery.Queued
  }

  /** Call `watcher` once when this port closes. Returns the unsubscribe. */
  watchClose(watcher: () => void): () => void {
    if (this.closed) {
      watcher()
      return () => {}
    }
    this.closeWatchers.add(watcher)
    return () => this.closeWatchers.delete(watcher)
  }

  /** Queue one datagram from `source` as the receiver sees it, or drop it whole. */
  queue(source: PeerAddr, bytes: Uint8Array): DatagramDelivery {
    return this.enqueue(ownAddress(source), ownDatagram(bytes))
  }

  private enqueue(source: PeerAddr, bytes: Uint8Array): DatagramDelivery {
    const length = bytes.byteLength
    const full =
      this.records.length === RECORDS || this.charged + charge(length) > this.receiveBuffer
    if (this.closed || full || length > PAYLOAD_MAX) return DatagramDelivery.Dropped
    const copy = tryAllocate(this.allocate, length)
    if (!copy) return DatagramDelivery.Dropped
    copy.set(bytes)
    this.charged += charge(length)
    if (this.records.push({ source, bytes: copy }) > 1) return DatagramDelivery.Queued
    this.receiver.readable()
    return DatagramDelivery.First
  }

  /** The oldest record, or undefined when none is queued. */
  head(): DatagramHead | undefined {
    const record = this.records[0]
    return record && { length: record.bytes.byteLength, source: record.source }
  }

  /** Copy at most `length` payload bytes of the oldest record, taking the record if `consume`. */
  take(length: number, consume: boolean): Uint8Array {
    const record = this.records[0]
    if (!record) return new Uint8Array(0)
    if (!consume) return record.bytes.slice(0, length)
    this.records.shift()
    this.charged -= charge(record.bytes.byteLength)
    // The record is gone from the queue, so its reader owns the bytes.
    return record.bytes.subarray(0, length)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.records.length = 0
    this.release()
    const watchers = Array.from(this.closeWatchers)
    this.closeWatchers.clear()
    runAll("Closing a datagram port failed", watchers)
  }
}
