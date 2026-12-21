import { CellKind, type DescriptionCell } from "../../core/relay/description-cell.js"
import { CURSOR_CELL_BYTES } from "../../core/virtual-cursor.js"
import { NoticeWaits, type NoticeWaitsHost } from "./notice-waits.js"

const MAX_ALLOCATION_ID_LENGTH = 128

function validCell(value: unknown): value is DescriptionCell {
  if (!value || typeof value !== "object" || !("kind" in value) || !("buffer" in value))
    return false
  const { kind, buffer } = value
  if (!(buffer instanceof SharedArrayBuffer) || ("growable" in buffer && buffer.growable))
    return false
  if (kind === CellKind.OFFSET) return buffer.byteLength === CURSOR_CELL_BYTES
  if (kind !== CellKind.PIPE_FLAGS && kind !== CellKind.TTY_FLAGS) return false
  if (buffer.byteLength !== Int32Array.BYTES_PER_ELEMENT) return false
  if (kind === CellKind.PIPE_FLAGS && "allocationId" in value && value.allocationId !== undefined) {
    return (
      typeof value.allocationId === "string" &&
      value.allocationId.length > 0 &&
      value.allocationId.length <= MAX_ALLOCATION_ID_LENGTH
    )
  }
  return true
}

export interface PipeCellObserver {
  posted(allocationId: string, cellId: string): void
  dropped(cellId: string): void
}

interface PostedCell {
  readonly rootPid: number
  readonly cell: SharedArrayBuffer
}

/**
 * The description cells guests posted on their images' attachment ports, served to the
 * fs kernel by id. A lane posts a cell before it installs the file's kernel slot, on another
 * channel, so a kernel request can arrive first and waits for the post (`NoticeWaits`). A post
 * that can no longer arrive is answered `undefined`, and the kernel fails the operation `EIO`. A
 * request also ends with the description's release: the kernel asks only while the description is
 * open, so the release follows.
 *
 * What the page holds goes with the kernel's release, the guest's withdrawal of a refused install,
 * or the poster's root: a root's retirement drops every cell its processes posted, including one
 * whose lane was killed between its post and its install, which the kernel never knew. Cells that
 * were already handed to the kernel stay tracked in `#kernelMapped` until `released(cellId)` so
 * Part B `PIPE_FLAGS` accounting never drops a cell while the kernel still maps it.
 */
export class ServedCells {
  readonly #posted = new Map<string, PostedCell>()
  /** Ids the kernel released before their posts arrived. */
  readonly #releasedEarly = new Set<string>()
  /** Ids handed to the fs kernel via `cell()` and not yet released by `released()`. */
  readonly #kernelMapped = new Set<string>()
  /** `PIPE_FLAGS` cell ids with active Part B holds mapped to their physical allocation id. */
  readonly #pipeCells = new Map<string, string>()
  readonly #notices: NoticeWaits

  constructor(
    private readonly host: NoticeWaitsHost,
    private readonly onPipeCell?: PipeCellObserver,
  ) {
    this.#notices = new NoticeWaits(host)
  }

  /** Cells the page holds now. */
  get size(): number {
    return this.#posted.size
  }

  /** Ids released before their posts arrived that the page still remembers. */
  get releasedEarly(): number {
    return this.#releasedEarly.size
  }

  /** A guest of root `rootPid` posted `cell` as id `cellId`. The first post of an id wins. */
  post(rootPid: number, cellId: unknown, cell: unknown): void {
    if (typeof cellId !== "string" || this.#posted.has(cellId)) return
    if (!validCell(cell)) return
    if (this.#releasedEarly.delete(cellId)) return
    this.#posted.set(cellId, { rootPid, cell: cell.buffer })
    if (cell.kind === CellKind.PIPE_FLAGS && cell.allocationId !== undefined) {
      this.#pipeCells.set(cellId, cell.allocationId)
      this.onPipeCell?.posted(cell.allocationId, cellId)
    }
    this.#notices.arrived(cellId)
  }

  /** Physical pipe allocation id recorded for a live `PIPE_FLAGS` cell, if any. */
  allocationIdOf(cellId: string): string | undefined {
    return this.#pipeCells.get(cellId)
  }

  /**
   * Id `cellId`'s cell, which a lane of fs context `installer` posted. `undefined` when the
   * description goes first, when the post can no longer arrive, or when another root posted it.
   */
  async cell(cellId: string, installer: number): Promise<SharedArrayBuffer | undefined> {
    const rootPid = this.host.rootOf(installer)
    if (!this.#posted.has(cellId)) await this.#notices.until(cellId, rootPid)
    const posted = this.#posted.get(cellId)
    const foreign = rootPid !== undefined && posted?.rootPid !== rootPid
    if (foreign || !posted) return undefined
    this.#kernelMapped.add(cellId)
    return posted.cell
  }

  /**
   * An image of root `rootPid` had a notice dispatched or its join released: a request of that
   * root, or of an unknown one, whose post can no longer arrive is answered `undefined`.
   */
  noticed(rootPid: number): void {
    this.#notices.noticed(rootPid)
  }

  /**
   * The description that installed `cellId` is gone. The kernel asks for no cell after
   * this, so a request still waiting has its answer, and the id is remembered only for a post
   * still on its way.
   */
  released(cellId: string): void {
    const hadPosted = this.#posted.delete(cellId)
    const hadKernel = this.#kernelMapped.delete(cellId)
    if (!hadPosted && !hadKernel) this.#releasedEarly.add(cellId)
    this.#notices.arrived(cellId)
    if (this.#pipeCells.delete(cellId)) this.onPipeCell?.dropped(cellId)
  }

  /** The kernel refused the slot `cellId` was posted for; the post came first on the same port. */
  withdrawn(cellId: unknown): void {
    if (typeof cellId !== "string") return
    this.#posted.delete(cellId)
    if (!this.#kernelMapped.has(cellId) && this.#pipeCells.delete(cellId)) {
      this.onPipeCell?.dropped(cellId)
    }
  }

  /**
   * Root `rootPid` retired: the cells its processes posted go. No image of the root is left, so a
   * request for one after this is answered `undefined`. Cells already mapped by the kernel stay
   * held until `released(cellId)`.
   */
  rootRetired(rootPid: number): void {
    for (const [cellId, posted] of this.#posted) {
      if (posted.rootPid !== rootPid) continue
      this.#posted.delete(cellId)
      if (!this.#kernelMapped.has(cellId) && this.#pipeCells.delete(cellId)) {
        this.onPipeCell?.dropped(cellId)
      }
    }
    this.#releasedEarly.clear()
  }
}
