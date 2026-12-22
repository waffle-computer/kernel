import {
  COMPANION_TRANSFER_BYTES,
  COMPANION_TRANSFER_HEADER_BYTES,
  COMPANION_TRANSFER_HEADER_WORDS,
  COMPANION_TRANSFER_PAYLOAD_BYTES,
  CompanionTransferState,
  CompanionTransferWord,
  MAX_COMPANION_BYTES,
} from "../../../core/control/companion-transfer.js"
import { RuntimeFileError } from "../../../core/control/runtime-file-error.js"
import {
  CompanionRefusedError,
  type PreparedCompanion,
} from "../../../interrupt/companion-store.js"
import { WafflifyMemoryError } from "../../../interrupt/wafflify.js"
import { bytes, type RuntimeReservations } from "../../../memory/reservations.js"
import { SharedMemoryAdmissionError } from "../../../memory/shared-memory-refusal.js"
import { outOfMemory } from "../../../proc/start-failure.js"
import { ProcessErrno } from "../../../proc/types.js"
import type { RuntimeWorkerMessage } from "../../worker/contracts.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { ThreadParkHold } from "../threads/park.js"

const NO_ERRNO = 0
const FIRST_CHUNK_SEQ = 0
const EMPTY_TOTAL_LEN = 0
const EMPTY_CHUNK_LEN = 0

export type CompanionTransferMessage = Extract<
  RuntimeWorkerMessage,
  {
    type:
      | typeof WorkerMessageType.COMPANION_PREPARE
      | typeof WorkerMessageType.COMPANION_ACK
      | typeof WorkerMessageType.COMPANION_CANCEL
  }
>

export function isCompanionTransferMessage(
  data: RuntimeWorkerMessage,
): data is CompanionTransferMessage {
  return (
    data.type === WorkerMessageType.COMPANION_PREPARE ||
    data.type === WorkerMessageType.COMPANION_ACK ||
    data.type === WorkerMessageType.COMPANION_CANCEL
  )
}

/** What the guest's `fork` fails with. See docs/host-abi.md#continuation-fork. */
function preparationErrno(error: unknown): number {
  if (
    error instanceof WafflifyMemoryError ||
    error instanceof SharedMemoryAdmissionError ||
    outOfMemory(error)
  )
    return ProcessErrno.NOMEM
  // EAGAIN would say that a limit was reached, and shells answer it by waiting and forking again.
  if (error instanceof RuntimeFileError || error instanceof CompanionRefusedError)
    return ProcessErrno.IO
  return ProcessErrno.AGAIN
}

/**
 * Page-side single-writer responder for one Worker's fixed 64 KiB `companionTransfer` SAB.
 * Serializes requests per Worker via `activeRequestId` and `cancelledUpTo` so a late producer
 * never clobbers a subsequent retry in the same epoch.
 */
export class CompanionTransferResponder {
  readonly sab: SharedArrayBuffer
  private readonly header: Int32Array<SharedArrayBuffer>
  private readonly payload: Uint8Array<SharedArrayBuffer>
  private activeRequestId = 0
  private cancelledUpTo = 0
  private activeAbort?: AbortController
  private activeBytes?: Uint8Array<ArrayBuffer>
  private totalChunks = 0
  private nextChunkSeq = 0
  private closed = false

  constructor(
    reservations: RuntimeReservations,
    private readonly park: ThreadParkHold,
    private readonly prepareCompanion: (signal: AbortSignal) => Promise<PreparedCompanion>,
  ) {
    const sab = reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(COMPANION_TRANSFER_BYTES),
    })
    park.retainControl(reservations.charge("control", sab))
    this.sab = sab
    this.header = new Int32Array(sab, 0, COMPANION_TRANSFER_HEADER_WORDS)
    this.payload = new Uint8Array(
      sab,
      COMPANION_TRANSFER_HEADER_BYTES,
      COMPANION_TRANSFER_PAYLOAD_BYTES,
    )
  }

  receive(message: CompanionTransferMessage): void {
    if (this.closed) return
    switch (message.type) {
      case WorkerMessageType.COMPANION_PREPARE:
        this.handlePrepare(message.requestId)
        return
      case WorkerMessageType.COMPANION_ACK:
        this.handleAck(message.requestId, message.chunkSeq)
        return
      case WorkerMessageType.COMPANION_CANCEL:
        this.handleCancel(message.requestId)
        return
    }
  }

  close(): void {
    this.closed = true
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.activeBytes = undefined
  }

  private isActive(requestId: number): boolean {
    return !this.closed && requestId === this.activeRequestId && requestId > this.cancelledUpTo
  }

  private handlePrepare(requestId: number): void {
    if (!Number.isSafeInteger(requestId) || requestId <= 0) return
    if (requestId <= this.activeRequestId || requestId <= this.cancelledUpTo) return
    this.activeAbort?.abort()
    const controller = new AbortController()
    this.activeAbort = controller
    this.activeRequestId = requestId
    this.activeBytes = undefined
    this.totalChunks = 0
    this.nextChunkSeq = 0
    void this.runPrepare(requestId, controller)
  }

  private async runPrepare(requestId: number, controller: AbortController): Promise<void> {
    try {
      const prepared = await this.prepareCompanion(controller.signal)
      if (this.activeAbort === controller) this.activeAbort = undefined
      if (!this.isActive(requestId)) return
      const { bytes: companionBytes } = prepared
      if (companionBytes.byteLength === 0 || companionBytes.byteLength > MAX_COMPANION_BYTES) {
        this.publishError(requestId, ProcessErrno.AGAIN)
        return
      }
      this.activeBytes = companionBytes
      this.totalChunks = Math.ceil(companionBytes.byteLength / COMPANION_TRANSFER_PAYLOAD_BYTES)
      this.nextChunkSeq = FIRST_CHUNK_SEQ
      this.publishFirstChunk(requestId)
    } catch (error) {
      if (this.activeAbort === controller) this.activeAbort = undefined
      if (!this.isActive(requestId)) return
      this.publishError(requestId, preparationErrno(error))
    }
  }

  private publishFirstChunk(requestId: number): void {
    const source = this.activeBytes
    if (!source || !this.isActive(requestId)) return
    const chunkLen = Math.min(COMPANION_TRANSFER_PAYLOAD_BYTES, source.byteLength)
    // Publish STATE=IDLE before switching REQUEST_ID so the Worker cannot observe partial metadata.
    Atomics.store(this.header, CompanionTransferWord.STATE, CompanionTransferState.IDLE)
    this.payload.set(source.subarray(0, chunkLen), 0)
    Atomics.store(this.header, CompanionTransferWord.TOTAL_LEN, source.byteLength)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_SEQ, FIRST_CHUNK_SEQ)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_LEN, chunkLen)
    Atomics.store(this.header, CompanionTransferWord.ERRNO, NO_ERRNO)
    Atomics.store(this.header, CompanionTransferWord.REQUEST_ID, requestId)
    const published =
      Atomics.compareExchange(
        this.header,
        CompanionTransferWord.STATE,
        CompanionTransferState.IDLE,
        CompanionTransferState.CHUNK_READY,
      ) === CompanionTransferState.IDLE
    if (!published) {
      this.activeBytes = undefined
      return
    }
    this.park.wake()
  }

  private publishNextChunk(requestId: number, seq: number): void {
    const source = this.activeBytes
    if (!source || !this.isActive(requestId)) return
    if (Atomics.load(this.header, CompanionTransferWord.REQUEST_ID) !== requestId) return
    if (Atomics.load(this.header, CompanionTransferWord.CHUNK_SEQ) !== seq - 1) return
    if (Atomics.load(this.header, CompanionTransferWord.STATE) !== CompanionTransferState.CHUNK_ACK)
      return
    const offset = seq * COMPANION_TRANSFER_PAYLOAD_BYTES
    const chunkLen = Math.min(COMPANION_TRANSFER_PAYLOAD_BYTES, source.byteLength - offset)
    if (chunkLen <= 0) {
      this.activeBytes = undefined
      return
    }
    this.payload.set(source.subarray(offset, offset + chunkLen), 0)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_LEN, chunkLen)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_SEQ, seq)
    const published =
      Atomics.compareExchange(
        this.header,
        CompanionTransferWord.STATE,
        CompanionTransferState.CHUNK_ACK,
        CompanionTransferState.CHUNK_READY,
      ) === CompanionTransferState.CHUNK_ACK
    if (!published) {
      this.activeBytes = undefined
      return
    }
    this.park.wake()
  }

  private publishError(requestId: number, errno: number): void {
    if (!this.isActive(requestId)) return
    this.activeBytes = undefined
    Atomics.store(this.header, CompanionTransferWord.STATE, CompanionTransferState.IDLE)
    Atomics.store(this.header, CompanionTransferWord.TOTAL_LEN, EMPTY_TOTAL_LEN)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_SEQ, FIRST_CHUNK_SEQ)
    Atomics.store(this.header, CompanionTransferWord.CHUNK_LEN, EMPTY_CHUNK_LEN)
    Atomics.store(this.header, CompanionTransferWord.ERRNO, errno)
    Atomics.store(this.header, CompanionTransferWord.REQUEST_ID, requestId)
    const published =
      Atomics.compareExchange(
        this.header,
        CompanionTransferWord.STATE,
        CompanionTransferState.IDLE,
        CompanionTransferState.FAILED,
      ) === CompanionTransferState.IDLE
    if (published) this.park.wake()
  }

  private handleAck(requestId: number, chunkSeq: number): void {
    if (!this.isActive(requestId) || !this.activeBytes) return
    if (chunkSeq !== this.nextChunkSeq) return
    this.nextChunkSeq = chunkSeq + 1
    if (this.nextChunkSeq >= this.totalChunks) {
      this.activeBytes = undefined
      return
    }
    this.publishNextChunk(requestId, this.nextChunkSeq)
  }

  private handleCancel(requestId: number): void {
    if (!Number.isSafeInteger(requestId) || requestId <= 0) return
    if (requestId > this.cancelledUpTo) this.cancelledUpTo = requestId
    if (requestId < this.activeRequestId) return
    this.activeAbort?.abort()
    this.activeAbort = undefined
    this.activeBytes = undefined
    if (Atomics.load(this.header, CompanionTransferWord.REQUEST_ID) === requestId) {
      Atomics.store(this.header, CompanionTransferWord.STATE, CompanionTransferState.CANCELLED)
    }
  }
}
