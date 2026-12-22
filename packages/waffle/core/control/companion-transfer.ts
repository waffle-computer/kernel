import { Int32ArrayConstructor, objectFreeze } from "../../proc/intrinsics/core.ts"

/** Fixed size of the per-Worker companion-transfer staging buffer (64 KiB). */
export const COMPANION_TRANSFER_BYTES = 65_536

/** Header reserved at the front of the companion-transfer buffer (8 Int32 words). */
export const COMPANION_TRANSFER_HEADER_BYTES = 32

/** Payload capacity of one companion-transfer chunk (`65_504` bytes). */
export const COMPANION_TRANSFER_PAYLOAD_BYTES =
  COMPANION_TRANSFER_BYTES - COMPANION_TRANSFER_HEADER_BYTES

/** Number of Int32 words in the companion-transfer header. */
export const COMPANION_TRANSFER_HEADER_WORDS =
  COMPANION_TRANSFER_HEADER_BYTES / Int32ArrayConstructor.BYTES_PER_ELEMENT

/** Maximum synthesized companion Wasm binary accepted over the transfer buffer. */
export const MAX_COMPANION_BYTES = 256 * 1024 * 1024

/** Default bounded deadline (ms) for pre-reserve companion preparation before returning `-EAGAIN`. */
export const COMPANION_PREPARE_DEADLINE_MS = 60_000

/** What the Worker's deadline keeps for hearing of a failed download, or for building with the file. */
const AFTER_DOWNLOAD_MS = 15_000

/**
 * How long the page waits for `wafflify.wasm`, its automatic retry included. It ends before the
 * deadline of the Worker that started the download, which would otherwise leave without a reason.
 */
export const COMPANION_DOWNLOAD_LIMIT_MS = COMPANION_PREPARE_DEADLINE_MS - AFTER_DOWNLOAD_MS

/** Header Int32 word offsets in the 64 KiB `companionTransfer` SharedArrayBuffer. */
export const CompanionTransferWord = objectFreeze({
  REQUEST_ID: 0,
  STATE: 1,
  CHUNK_SEQ: 2,
  CHUNK_LEN: 3,
  TOTAL_LEN: 4,
  ERRNO: 5,
} as const)

/** Handshake states in `CompanionTransferWord.STATE`. */
export const CompanionTransferState = objectFreeze({
  IDLE: 0,
  CHUNK_READY: 1,
  CHUNK_ACK: 2,
  DONE: 3,
  FAILED: 4,
  CANCELLED: 5,
} as const)
export type CompanionTransferState =
  (typeof CompanionTransferState)[keyof typeof CompanionTransferState]
