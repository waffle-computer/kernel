import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { VfsEngine } from "../engine.js"
import { FrameDelivery } from "../ofd.js"
import { retryStaleRevision } from "../walk-retry.js"
import { encodeEntryVersion } from "./codec.js"
import type { AttachedLaneState } from "./dispatcher-state.js"
import { LANE_PAYLOAD_BYTES } from "./lane-layout.js"

// A fused readFile opens one revision of a file and streams it to the guest in lane frames. A
// local read never fails ESTALE, so a revision that changes under the read is opened again
// before the first frame goes out, and fails the reply EIO after.

export type FusedReadStream = Awaited<ReturnType<VfsEngine["openFusedReadStream"]>>

/** An open fused readFile: its stream, the encoded version header and the first chunk. */
export interface FusedOpening {
  readonly stream: FusedReadStream
  readonly header: Uint8Array
  readonly first: Uint8Array
}

/** The most bytes an encoded entry version takes. */
const FUSED_HEADER_BYTES = 1024

/**
 * Open a fused readFile and read its first chunk before any frame is sent. A local read never
 * fails ESTALE, so an open or a first chunk that fails it (a revision that changed under the read,
 * or a fallback snapshot that changed while it was taken) is opened once more, and a second
 * change in a row is a read error.
 */
export async function openFusedFirstChunk(
  open: () => Promise<FusedReadStream>,
): Promise<FusedOpening> {
  try {
    return await retryStaleRevision(() => readFusedFirstChunk(open))
  } catch (err) {
    throw keptChanging(err)
  }
}

async function readFusedFirstChunk(open: () => Promise<FusedReadStream>): Promise<FusedOpening> {
  const stream = await open()
  try {
    const headerBuf = new Uint8Array(FUSED_HEADER_BYTES)
    const headerLen = encodeEntryVersion(stream.version, headerBuf, 0)
    const first = new Uint8Array(Math.min(LANE_PAYLOAD_BYTES - headerLen, Number(stream.size)))
    const n = first.byteLength > 0 ? await stream.readChunk(first, 0n) : 0
    return { stream, header: headerBuf.subarray(0, headerLen), first: first.subarray(0, n) }
  } catch (err) {
    await stream.close()
    throw err
  }
}

/**
 * Read a later chunk. A revision that changed after frames went out fails the reply `EIO`: a
 * whole-file read cut short would hand the guest a prefix labelled with the whole revision's
 * version, so it ends with an error, as an interrupted reply does.
 */
async function readFusedChunk(
  stream: FusedReadStream,
  into: Uint8Array,
  offset: number,
): Promise<number> {
  try {
    return await stream.readChunk(into, BigInt(offset))
  } catch (err) {
    throw keptChanging(err)
  }
}

/** `err`, or `EIO` when it says the revision changed (`ESTALE`): a guest read never sees it. */
function keptChanging(err: unknown): unknown {
  if (!isVfsErrnoError(err) || err.errno !== Errno.ESTALE) return err
  return new VfsErrnoError(Errno.EIO, "The file kept changing while it was read")
}

export interface FusedReplyHost {
  canAdmit(state: AttachedLaneState): boolean
  finishOk(state: AttachedLaneState, resultVal: bigint, frameLen: number): boolean
  sendFrame(
    state: AttachedLaneState,
    frameSeq: number,
    frameLen: number,
    signal: AbortSignal,
  ): Promise<FrameDelivery>
}

export async function streamFusedReplyFrames(
  host: FusedReplyHost,
  state: AttachedLaneState,
  { stream, header, first }: FusedOpening,
  signal: AbortSignal,
): Promise<void> {
  const headerLen = header.byteLength
  const fileTotal = Number(stream.size)
  if (!host.canAdmit(state)) return
  state.view.payload.set(header, 0)
  state.view.payload.set(first, headerLen)
  let fileOff = first.byteLength
  if (fileOff >= fileTotal) {
    host.finishOk(state, BigInt(fileOff), headerLen + fileOff)
    return
  }
  let frameSeq = 1
  const firstOutcome = await host.sendFrame(state, frameSeq++, headerLen + fileOff, signal)
  if (firstOutcome !== FrameDelivery.ACCEPTED) {
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted")
    return
  }
  const scratch = new Uint8Array(Math.min(LANE_PAYLOAD_BYTES, fileTotal - fileOff))
  while (fileOff < fileTotal) {
    if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted")
    const want = Math.min(scratch.byteLength, fileTotal - fileOff)
    const n = await readFusedChunk(stream, scratch.subarray(0, want), fileOff)
    if (n === 0 || !host.canAdmit(state)) break
    state.view.payload.set(scratch.subarray(0, n), 0)
    fileOff += n
    if (fileOff >= fileTotal) {
      host.finishOk(state, BigInt(fileOff), n)
      return
    }
    const outcome = await host.sendFrame(state, frameSeq++, n, signal)
    if (outcome !== FrameDelivery.ACCEPTED) {
      if (signal.aborted) throw new VfsErrnoError(Errno.EINTR, "readFile interrupted")
      return
    }
  }
  host.finishOk(state, BigInt(fileOff), 0)
}
