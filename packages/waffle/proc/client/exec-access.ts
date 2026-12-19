import { allocateSharedControl } from "../../memory/control.ts"
import type { ExecAccessTicket } from "../abi.js"
import {
  EXEC_ACCESS_CELL,
  EXEC_ACCESS_COMPLETION_BYTES,
  EXEC_ACCESS_NO_RESULT,
  ExecAccessState,
} from "../exec.js"
import {
  Int32ArrayConstructor,
  SetConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  setAdd,
  setDelete,
  setForEach,
  typedArrayBuffer,
} from "../intrinsics.ts"

/**
 * The executable queries of one image, each with its own answer cell. A signal handler can ask while
 * the query it interrupted still waits, so a cell is used again only once its query read the answer.
 */
export class ExecAccessQueries {
  private readonly waiting = new SetConstructor<Int32Array>()
  /** A cell whose answer was read. The page no longer writes it. */
  private free: Int32Array | undefined

  /** `cancelled` tells the page that a query it may still be serving was withdrawn. */
  constructor(private readonly cancelled: () => void) {}

  submit(post: (completion: SharedArrayBuffer) => void): ExecAccessTicket {
    const cells =
      this.free ?? new Int32ArrayConstructor(allocateSharedControl(EXEC_ACCESS_COMPLETION_BYTES))
    this.free = undefined
    atomicsStore(cells, EXEC_ACCESS_CELL.RESULT, EXEC_ACCESS_NO_RESULT)
    atomicsStore(cells, EXEC_ACCESS_CELL.STATE, ExecAccessState.PENDING)
    setAdd(this.waiting, cells)
    try {
      post(typedArrayBuffer(cells) as SharedArrayBuffer)
    } catch (error) {
      atomicsStore(cells, EXEC_ACCESS_CELL.STATE, ExecAccessState.CANCELLED)
      setDelete(this.waiting, cells)
      throw error
    }
    let answer: number | undefined
    const read = (): number => {
      if (answer === undefined) {
        answer = atomicsLoad(cells, EXEC_ACCESS_CELL.RESULT)
        setDelete(this.waiting, cells)
        this.free = cells
      }
      return answer
    }
    return {
      poll: () => {
        if (answer !== undefined) return answer
        const done = atomicsLoad(cells, EXEC_ACCESS_CELL.STATE) === ExecAccessState.DONE
        return done ? read() : undefined
      },
      cancel: () => (answer !== undefined || !this.withdraw(cells) ? read() : undefined),
    }
  }

  /** The process exits: nobody reads an answer any more. */
  retire(): void {
    setForEach(this.waiting, (cells) => void this.withdraw(cells))
  }

  /** False if the page answered first. A withdrawn cell is never used again: the page may hold it. */
  private withdraw(cells: Int32Array): boolean {
    const { PENDING, CANCELLED, DONE } = ExecAccessState
    const previous = atomicsCompareExchange(cells, EXEC_ACCESS_CELL.STATE, PENDING, CANCELLED)
    if (previous === DONE) return false
    setDelete(this.waiting, cells)
    if (previous === PENDING) this.cancelled()
    return true
  }
}
