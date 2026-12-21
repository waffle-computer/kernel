import type { PipeController, PipeEndpointHandle } from "../../proc/pipes.js"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"
import type { NoticeWaitsHost } from "./notice-waits.js"
import { ServedCells, type PipeCellObserver } from "./served-cells.js"
import { ServedPipes } from "./pipes/served.js"

/**
 * What the page serves the fs kernel from images' attachment ports: Worker-created pipes and
 * description cells. A kernel request for either can arrive before its notice and waits
 * for it; the attachment joins' dispatches end those waits through `attachPipe` and `noticed`.
 */
export class ServedAttachments {
  readonly pipes: ServedPipes
  readonly cells: ServedCells

  constructor(
    private readonly broker: Pick<
      WorkerPipeBroker,
      "attach" | "sharedHandle" | "rootOf" | "release"
    >,
    host: NoticeWaitsHost,
    onPipeCell?: PipeCellObserver,
  ) {
    this.pipes = new ServedPipes(broker, host)
    this.cells = new ServedCells(host, onPipeCell)
  }

  /** The canonical attach of an image's pipe notice under its root; a map waiting on it is served. */
  attachPipe(handle: PipeEndpointHandle, rootPid: number): Pick<PipeController, "closed"> {
    const controller = this.broker.attach(handle, rootPid)
    this.pipes.attached(handle.id)
    return controller
  }

  /** An image of root `rootPid` had a notice dispatched or its join released. */
  noticed(rootPid: number): void {
    this.cells.noticed(rootPid)
    this.pipes.noticed(rootPid)
  }
}
