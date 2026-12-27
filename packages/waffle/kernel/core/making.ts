/**
 * The list from which a system gets its first files, see `making.rs` of the core. An order says what has to be at a path. What is
 * there already stays, but for what the order says otherwise. So the same list can be made again, and ends the same.
 *
 * The numbers here are for Rust too, see `tooling/kernel-numbers.ts`.
 */
import { AREA } from "./area.ts"

/** What an order makes. */
export const Making = {
  /** A directory, and all above it that is missing. They belong to whoever has the one above, and right below `/` to root. */
  DIRECTORY: 1,
  /** Nothing. It only changes what is there. */
  ATTRIBUTES: 2,
  DEVICE: 3,
  LINK: 4,
  /** A file whose bytes come later. It has their size, and something that stands for them. */
  LATER: 5,
  /** A small file with its bytes. */
  TEXT: 6,
  /** An empty volume in memory. */
  MOUNT: 7,
} as const

/** What else an order says, a bit each. */
export const MakingHow = {
  /** `UID` and `GID` count. A directory gets them also when it is there, unless that user has it. */
  GIVES_OWNER: 1,
  /** `MODE` counts also for a directory that is there. */
  GIVES_MODE: 2,
  /** What a link on the way leads to is made too. */
  IS_NEEDED: 4,
  /** A name that is missing in this directory can still come from the page. */
  NAMES_COME: 8,
  /** The names in this volume are worked out, as in `/proc`. */
  NAMES_COMPUTED: 16,
  /** Nothing is mounted where files are. */
  IF_EMPTY: 32,
  /** The link has no time, which says that the page has made it. Such a one gets this text when it has another. */
  IS_OURS: 64,
  /** The file is a program of the system. An older one becomes this one, as long as nobody else has written to it. */
  OF_IMAGE: 128,
  /** A file that is there gets these bytes when it has others. Nothing else than a file or a device may be there. */
  REPLACES: 256,
  /** The pages of this volume don't count for what all of them may have. */
  OWN_ROOM: 512,
  /** Only where the page has looked. It says beside the call where the path begins and what it has seen there. */
  AS_SEEN: 1024,
} as const

/** The words of an order. Its path comes behind them, and then its text. The next order begins at a multiple of eight bytes. */
export const ORDER = {
  KIND: 0,
  HOW: 1,
  /** Only permissions. */
  MODE: 2,
  PATH_LENGTH: 3,
  /** Where a link leads, the bytes of a file, or what stands for them. */
  TEXT_LENGTH: 4,
  /** The number of a device, or how many pages the files of a volume may fill. */
  VALUE: 5,
  /** The size of a file whose bytes come later, eight bytes. */
  FILE_SIZE: 6,
  UID: 6,
  GID: 7,
  WORDS: 8,
} as const

export interface Owner {
  readonly uid: number
  readonly gid: number
}
/** What a directory has afterwards, whether it was there or not. */
interface Attributes {
  readonly path: string
  readonly owner?: Owner
  readonly mode?: number
  readonly namesCome?: boolean
}
export interface DirectoryOrder extends Attributes {
  readonly kind: typeof Making.DIRECTORY
  readonly isNeeded?: boolean
}
export interface AttributesOrder extends Attributes {
  readonly kind: typeof Making.ATTRIBUTES
  readonly asSeen?: boolean
}
export interface DeviceOrder {
  readonly kind: typeof Making.DEVICE
  readonly path: string
  readonly device: number
  readonly mode: number
  /** Whoever has the directory, when it isn't said. */
  readonly owner?: Owner
}
export interface LinkOrder {
  readonly kind: typeof Making.LINK
  readonly path: string
  readonly target: string
  readonly isOurs?: boolean
}
export interface LaterOrder {
  readonly kind: typeof Making.LATER
  readonly path: string
  readonly mode: number
  readonly size: number
  readonly source: Int32Array
  readonly isOfImage?: boolean
  /** It belongs to whom the page acts for then, and otherwise to whoever has the directory. */
  readonly asSeen?: boolean
}
export interface TextOrder {
  readonly kind: typeof Making.TEXT
  readonly path: string
  readonly mode: number
  /** One page at most. */
  readonly bytes: Uint8Array
  readonly replaces?: boolean
}
export interface MountOrder {
  readonly kind: typeof Making.MOUNT
  readonly path: string
  readonly mode: number
  readonly pages: number
  /** For the system's own files, see `SYSTEM_PAGES`. */
  readonly hasOwnRoom?: boolean
  readonly isComputed?: boolean
  readonly namesCome?: boolean
  readonly ifEmpty?: boolean
}
export type Order =
  | DirectoryOrder
  | AttributesOrder
  | DeviceOrder
  | LinkOrder
  | LaterOrder
  | TextOrder
  | MountOrder

const WORD_BYTES = 4
const HEAD_BYTES = ORDER.WORDS * WORD_BYTES
const ALIGNED = 8
/** So much of a list the core takes at once. */
export const LIST_BYTES = AREA.PATH_ROOM
const NOTHING = new Uint8Array(0)

/** An order as the core reads it, before its path. */
interface Written {
  readonly how: number
  readonly mode?: number
  readonly value?: number
  readonly size?: number
  readonly owner?: Owner | undefined
  readonly text?: Uint8Array
}
/** As everywhere in the store, each character is one byte. */
function bytesOf(text: string): Uint8Array {
  return Uint8Array.from(text, (letter) => letter.charCodeAt(0))
}
const wordsAsBytes = ({ buffer, byteOffset, byteLength }: Int32Array): Uint8Array =>
  new Uint8Array(buffer, byteOffset, byteLength)
/** The sum of the bits whose condition holds. */
const bits = (...given: readonly (readonly [bit: number, holds: unknown])[]): number =>
  given.reduce((sum, [bit, holds]) => (holds ? sum | bit : sum), 0)

const attributes = ({ owner, mode, namesCome }: Attributes, more = 0): Written => ({
  how:
    more |
    bits(
      [MakingHow.GIVES_OWNER, owner],
      [MakingHow.GIVES_MODE, mode !== undefined],
      [MakingHow.NAMES_COME, namesCome],
    ),
  mode: mode ?? 0,
  owner,
})
function written(order: Order): Written {
  switch (order.kind) {
    case Making.DIRECTORY:
      return attributes(order, bits([MakingHow.IS_NEEDED, order.isNeeded]))
    case Making.ATTRIBUTES:
      return attributes(order, bits([MakingHow.AS_SEEN, order.asSeen]))
    case Making.DEVICE:
      return {
        how: bits([MakingHow.GIVES_OWNER, order.owner]),
        mode: order.mode,
        value: order.device,
        owner: order.owner,
      }
    case Making.LINK:
      return { how: bits([MakingHow.IS_OURS, order.isOurs]), text: bytesOf(order.target) }
    case Making.LATER:
      return {
        how: bits([MakingHow.OF_IMAGE, order.isOfImage], [MakingHow.AS_SEEN, order.asSeen]),
        mode: order.mode,
        size: order.size,
        // Even an empty program needs its source to identify the image it belongs to.
        text: order.isOfImage || order.size > 0 ? wordsAsBytes(order.source) : NOTHING,
      }
    case Making.TEXT:
      return {
        how: bits([MakingHow.REPLACES, order.replaces]),
        mode: order.mode,
        text: order.bytes,
      }
    case Making.MOUNT:
      return {
        how: bits(
          [MakingHow.NAMES_COMPUTED, order.isComputed],
          [MakingHow.NAMES_COME, order.namesCome],
          [MakingHow.IF_EMPTY, order.ifEmpty],
          [MakingHow.OWN_ROOM, order.hasOwnRoom],
        ),
        mode: order.mode,
        value: order.pages,
      }
  }
}
function encoded(order: Order): Uint8Array {
  const { how, mode = 0, value = 0, size, owner, text = NOTHING } = written(order)
  const path = bytesOf(order.path)
  const end = HEAD_BYTES + path.length + text.length
  if (end > LIST_BYTES) throw new RangeError(`no room for what has to be at ${order.path}`)
  const bytes = new Uint8Array(Math.ceil(end / ALIGNED) * ALIGNED)
  const head = new DataView(bytes.buffer)
  const put = (word: number, number: number): void => head.setInt32(word * WORD_BYTES, number, true)
  put(ORDER.KIND, order.kind)
  put(ORDER.HOW, how)
  put(ORDER.MODE, mode)
  put(ORDER.PATH_LENGTH, path.length)
  put(ORDER.TEXT_LENGTH, text.length)
  put(ORDER.VALUE, value)
  if (size !== undefined) head.setFloat64(ORDER.FILE_SIZE * WORD_BYTES, size, true)
  if (owner) {
    put(ORDER.UID, owner.uid)
    put(ORDER.GID, owner.gid)
  }
  bytes.set(path, HEAD_BYTES)
  bytes.set(text, HEAD_BYTES + path.length)
  return bytes
}

/** A part of a list, as long as the core takes it at once. */
export interface Part {
  readonly bytes: Uint8Array
  /** Where each of its orders begins. */
  readonly orders: ReadonlyMap<number, Order>
}
/** The orders in the same order, in as few parts as they fit into. */
export function partsOf(orders: readonly Order[]): Part[] {
  const parts: Part[] = []
  let bytes = new Uint8Array(LIST_BYTES)
  let begins = new Map<number, Order>()
  let end = 0
  const finish = (): void => {
    if (end > 0) parts.push({ bytes: bytes.subarray(0, end), orders: begins })
    bytes = new Uint8Array(LIST_BYTES)
    begins = new Map()
    end = 0
  }
  for (const order of orders) {
    const next = encoded(order)
    if (end + next.length > LIST_BYTES) finish()
    bytes.set(next, end)
    begins.set(end, order)
    end += next.length
  }
  finish()
  return parts
}
