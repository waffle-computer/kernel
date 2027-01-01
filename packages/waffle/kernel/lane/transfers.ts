/** Messages that are larger than the window. The lane takes `PIECE_BYTES` of them at a time. */
import { Message } from "../abi/socket-wire.ts"
import { EFAULT, type GuestMemory } from "../abi/wire.ts"
import { PIECE_BYTES } from "./layout.ts"

type Call = (...args: number[]) => number
/** The arguments that all calls for messages begin with, behind the descriptor. */
enum Argument {
  Bytes = 1,
  Length = 2,
  Flags = 3,
  /** Only of `recvmsg`. */
  Files = 6,
}
/** How much was moved is a number of this size. */
const COUNT_BYTES = 4
/** The kernel takes each piece for a call of its own, so between two of them somebody has to look at this. */
export interface Cut {
  /** A handler that ends waits has run since the first piece. */
  isCut: boolean
  /** How many values the last receive has written for this argument, also when the program has left out the pointer for that. */
  written(argument: Argument): number
}
interface Transfer {
  /** The argument that points to how much was moved. */
  readonly moved: number
  /** The one that says how many descriptors go with the message. Only the first piece has them. */
  readonly descriptors?: number
  /** The argument that points to what the call tells about descriptors that found no room. */
  readonly cameFlags?: number
  readonly isSend?: boolean
}
const TRANSFERS: Readonly<Record<string, Transfer>> = {
  "runtime_net.send": { moved: 4, isSend: true },
  "runtime_net.sendto": { moved: 6, isSend: true },
  "runtime_net.sendmsg": { moved: 8, isSend: true, descriptors: 7 },
  "runtime_net.recv": { moved: 4 },
  "runtime_net.recvfrom": { moved: 6 },
  "runtime_net.recvmsg": { moved: 8, cameFlags: 9 },
}

/**
 * On Linux a call that waits sends all that it was given, and one that receives waits for all only with `MSG_WAITALL`.
 * A datagram is never in pieces: the kernel refuses the first, which is longer than any.
 */
const isWhole = ({ isSend }: Transfer, length: number, flags: number): boolean =>
  length <= PIECE_BYTES ||
  (!isSend && (flags & (Message.WAITALL | Message.PEEK)) !== Message.WAITALL)

/**
 * As on Linux, a receive ends behind the bytes that descriptors came with. Another piece would write over how many these are,
 * and the program would never close them.
 */
function haveFilesCome(
  guest: GuestMemory,
  cut: Cut,
  { cameFlags }: Transfer,
  args: readonly number[],
): boolean {
  if (cameFlags === undefined) return false
  if (cut.written(Argument.Files) !== 0) return true
  // The kernel takes an address of 0 for a program that doesn't want to know.
  const at = args[cameFlags]! >>> 0
  return at !== 0 && (guest.take(at, COUNT_BYTES)!.getUint32(0, true) & Message.CTRUNC) !== 0
}

/** `call` as it is, or made as often as a large message needs. */
export function inPieces(guest: GuestMemory, cut: Cut, key: string, call: Call): Call {
  const transfer = TRANSFERS[key]
  if (!transfer) return call
  return (...args) => {
    const length = args[Argument.Length]! >>> 0
    const from = args[Argument.Bytes]! >>> 0
    // The kernel says what is wrong with a message that is not in memory.
    if (isWhole(transfer, length, args[Argument.Flags]!) || !guest.holds(from, length))
      return call(...args)
    cut.isCut = false
    return moveAll(guest, cut, transfer, call, args)
  }
}
function moveAll(
  guest: GuestMemory,
  cut: Cut,
  transfer: Transfer,
  call: Call,
  args: number[],
): number {
  const [from, length] = [args[Argument.Bytes]! >>> 0, args[Argument.Length]! >>> 0]
  const at = args[transfer.moved]! >>> 0
  if (!guest.holds(at, COUNT_BYTES)) return EFAULT
  const told = (): number =>
    transfer.isSend ? guest.take(at, COUNT_BYTES)!.getUint32(0, true) : cut.written(Argument.Bytes)
  let done = 0
  while (done < length) {
    const bytes = Math.min(length - done, PIECE_BYTES)
    args[Argument.Bytes] = from + done
    args[Argument.Length] = bytes
    const errno = call(...args)
    // As for every call that has moved something, the error is for the next one.
    if (errno !== 0 && done === 0) return errno
    const moved = errno === 0 ? told() : 0
    done += moved
    if (moved < bytes || haveFilesCome(guest, cut, transfer, args)) break
    if (transfer.isSend) args[Argument.Flags]! |= Message.NOSIGNAL
    // On Linux such a call goes on until it would have to wait, and then answers with what it has moved.
    if (cut.isCut) args[Argument.Flags]! |= Message.DONTWAIT
    if (transfer.descriptors) args[transfer.descriptors] = 0
  }
  if (at !== 0) guest.view.setUint32(at, done, true)
  return 0
}
