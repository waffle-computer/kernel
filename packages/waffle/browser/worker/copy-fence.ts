import { CopyWord, NO_COPY, WriterState } from "../../core/control/park-lane.js"
import {
  atomicsCompareExchange,
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  Int32ArrayConstructor,
} from "../../proc/intrinsics/core.js"

/**
 * One guest realm, one writer. Wasm instructions (including memory.grow) and synchronous
 * host writes run ACTIVE. A QUIET realm may move host frames but cannot touch guest output.
 * Publish ACTIVE before reading REQUEST, paired with the owner's request-before-sample.
 */
export class WorkerCopyFence {
  private readonly cells: Int32Array
  private quiet = false

  constructor(
    control: SharedArrayBuffer,
    private readonly wake: Int32Array,
    private readonly notifyOwner: () => void,
    private readonly checkResume: () => void,
    readonly acknowledgeDrain: () => void,
  ) {
    this.cells = new Int32ArrayConstructor(control)
  }

  checkpoint(): void {
    if (!this.quiet && atomicsLoad(this.cells, CopyWord.REQUEST) === NO_COPY) return
    this.park()
    this.resume()
  }

  /** Check the image as a wait does: only a current one may carry on with a refused request. */
  recheck(): void {
    if (this.park()) this.resume()
  }

  park(attaching = false): boolean {
    if (this.quiet) return false
    this.quiet = true
    atomicsStore(this.cells, CopyWord.WRITER, attaching ? WriterState.ATTACHING : WriterState.QUIET)
    if (atomicsLoad(this.cells, CopyWord.REQUEST) !== NO_COPY) this.notifyOwner()
    return true
  }

  /** Withdraw the quiescence claim. Only tryResume can authorize more guest
   * writes. A terminal wait also withdraws the claim on its way to a Wasm trap. */
  leavePark(): void {
    this.quiet = false
    atomicsStore(this.cells, CopyWord.WRITER, WriterState.ACTIVE)
  }

  /** A streaming reader can defer scatter while it still owes frame acknowledgements. */
  tryResume(): boolean {
    if (!this.quiet) return true
    if (atomicsLoad(this.cells, CopyWord.REQUEST) !== NO_COPY) return false
    this.checkResume()
    this.leavePark()
    if (atomicsLoad(this.cells, CopyWord.REQUEST) === NO_COPY) return true
    this.park()
    return false
  }

  resume(): void {
    if (!this.quiet) return
    for (;;) {
      const seq = atomicsLoad(this.wake, 0)
      // Includes the job stop. A continue never clears REQUEST. Its own nested
      // waits stay QUIET and the next iteration rechecks the incarnation.
      if (this.tryResume()) return
      this.checkResume()
      if (atomicsLoad(this.cells, CopyWord.REQUEST) !== NO_COPY) atomicsWait(this.wake, 0, seq)
    }
  }

  /** Keep the unconsumed frame in its lane until the owner joins the cancelled copy. */
  refuse(): void {
    for (;;) {
      const token = atomicsLoad(this.cells, CopyWord.REQUEST)
      if (token <= NO_COPY) return
      if (atomicsCompareExchange(this.cells, CopyWord.REQUEST, token, -token) !== token) continue
      this.notifyOwner()
      return
    }
  }
}
