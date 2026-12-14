import { CURSOR_CELL_BYTES, CursorCell } from "../../core/virtual-cursor.js"
import { BigInt64ArrayConstructor, Int32ArrayConstructor } from "../../proc/intrinsics/core.ts"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  ENDPOINT_POLL_NBYTES_SHIFT,
  EndpointIoOp,
  EndpointReadiness,
} from "../transport/lane-layout.js"
import type { RelayReply } from "./pipe-ring-relay.js"

/** Where the kernel maps the shared words it relays: the page they were posted to. */
export interface CellSource {
  /**
   * Cell `cellId`, which fs context `installer`'s lane posted; `undefined` once the
   * description is gone or the post can no longer arrive.
   */
  map(cellId: string, installer: number): Promise<SharedArrayBuffer | undefined>
}

/** A description whose shared word the kernel maps on demand. */
export interface CellTarget {
  readonly cellId: string
  /** The fs context that installed the description, whose lane posted the cell. */
  readonly installer: number
  /** The description (`CanonicalOfd.id`), the one user of the mapping. */
  readonly descriptionId: bigint
  /** False once the description is gone: its last close may race the relay's first load. */
  open(): boolean
}

export interface OffsetTarget extends CellTarget {
  readonly length: number
}

type MappedCell = CursorCell | Int32Array

/** One lazy mapping per open description. The kernel can lend a mapped flags word to a pipe view. */
export class CellRelay {
  private readonly cells = new Map<bigint, Promise<MappedCell | undefined>>()

  constructor(private readonly source: CellSource) {}

  /** Cells the relay maps now. */
  get mapped(): number {
    return this.cells.size
  }

  /**
   * One operation on `target`'s offset. A description already gone is never mapped: the kernel
   * asks the page for a cell only before it says the description is gone, on the same channel,
   * so the page settles every request it gets. A cell the page cannot serve for an open
   * description was lost with the image that posted it, and every operation on it fails `EIO`.
   */
  async serve(target: OffsetTarget, op: number, request: Uint8Array, arg: bigint) {
    const cell = await this.use(target)
    if (!(cell instanceof CursorCell)) throw lost()
    return operate(cell, target.length, op, request, arg)
  }

  async flags(target: CellTarget): Promise<Int32Array> {
    const cell = await this.use(target)
    if (!(cell instanceof Int32ArrayConstructor)) throw lost()
    return cell
  }

  /** Description `descriptionId` is gone: the kernel no longer maps its cell. */
  ended(descriptionId: bigint): void {
    this.cells.delete(descriptionId)
  }

  private async use(target: CellTarget): Promise<MappedCell | undefined> {
    if (!target.open()) throw closed()
    let cell = this.cells.get(target.descriptionId)
    if (!cell) {
      cell = this.source.map(target.cellId, target.installer).then(mappedCell)
      this.cells.set(target.descriptionId, cell)
    }
    const mapped = await cell
    if (!target.open()) throw closed()
    return mapped
  }
}

function closed(): VfsErrnoError {
  return new VfsErrnoError(Errno.EBADF, "The description is closed")
}

function lost(): VfsErrnoError {
  return new VfsErrnoError(Errno.EIO, "The description cell is missing or has the wrong kind")
}

function mappedCell(buffer: SharedArrayBuffer | undefined): MappedCell | undefined {
  if (!(buffer instanceof SharedArrayBuffer) || ("growable" in buffer && buffer.growable))
    return undefined
  if (buffer.byteLength === Int32ArrayConstructor.BYTES_PER_ELEMENT)
    return new Int32ArrayConstructor(buffer)
  if (buffer.byteLength !== CURSOR_CELL_BYTES) return undefined
  return new CursorCell(new BigInt64ArrayConstructor(buffer))
}

function offsetReply(offset: bigint | number): RelayReply {
  if (typeof offset === "number") throw new VfsErrnoError(Errno.EINVAL, "Invalid seek")
  return { res: offset, replyBytes: 0 }
}

function operate(
  cell: CursorCell,
  length: number,
  op: number,
  request: Uint8Array,
  arg: bigint,
): RelayReply {
  if (op === EndpointIoOp.READ) {
    const requested = arg > BigInt(length) ? length : Number(arg)
    return { res: BigInt(cell.claim(length, requested)), replyBytes: 0 }
  }
  if (op === EndpointIoOp.TELL) return offsetReply(cell.tell())
  if (op === EndpointIoOp.POLL) {
    const nbytes = BigInt(cell.remaining(length)) << ENDPOINT_POLL_NBYTES_SHIFT
    return { res: BigInt(EndpointReadiness.READABLE) | nbytes, replyBytes: 0 }
  }
  if (op !== EndpointIoOp.SEEK || request.byteLength < 1) {
    throw new VfsErrnoError(Errno.EINVAL, `Unknown cursor op ${op}`)
  }
  return offsetReply(cell.seek(BigInt.asIntN(64, arg), request[0]!, length))
}
