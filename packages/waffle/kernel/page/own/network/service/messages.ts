/**
 * Bytes and files of one message between a program and a service. The kernel has numbers for the files, which are open in the
 * process of the page's sockets. The service has only IDs of its listener.
 */
import type { ReceivedTransfer } from "../../../types/network.ts"
import type { ListenerFiles } from "./files.ts"

export interface Message {
  /** Empty only behind the last byte of the program. */
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Whoever gets the message has to close them. */
  readonly files: readonly number[]
  /** More files came than there was room for. */
  readonly isTruncated: boolean
}
/** One end of a stream whose messages can have files. */
export interface Carrier {
  /** Until some bytes have found room. The files go with the first of them, all or none, and the sender keeps its own. */
  send(bytes: Uint8Array, files: readonly number[]): Promise<number>
  receive(most: number, room: number): Promise<Message>
}
export type MessageFiles = Pick<ListenerFiles, "adopt" | "pinAll">

export interface Received {
  readonly data: Uint8Array<ArrayBuffer>
  readonly handles?: ReceivedTransfer["handles"]
  readonly truncated?: true
}

/** A send that waits looks the numbers up again, so they stay the same files until it is over. */
export async function sendWith(
  files: MessageFiles,
  carrier: Carrier,
  data: Uint8Array,
  ids: readonly string[],
): Promise<number> {
  const pins = files.pinAll(ids)
  try {
    return await carrier.send(
      data,
      pins.map(({ descriptor }) => descriptor),
    )
  } finally {
    for (const pin of pins) pin.unpin()
  }
}
export async function receiveInto(
  files: MessageFiles,
  carrier: Carrier,
  length: number,
  capacity: number,
): Promise<Received> {
  const { bytes: data, files: numbers, isTruncated } = await carrier.receive(length, capacity)
  if (numbers.length === 0) return isTruncated ? { data, truncated: true } : { data }
  // In the same step: nobody else knows them, so nobody else would close them.
  const adopted = files.adopt(numbers)
  const { handles } = adopted
  return isTruncated || adopted.isTruncated ? { data, handles, truncated: true } : { data, handles }
}
