import { memoizeLoad } from "../../core/control/memoize-load.js"
import type { CellRelay } from "./cell-relay.js"
import type { PageRequests } from "./page-request.js"
import { CellEventType, type KernelEventSink } from "./protocol.js"

/** Lazy relay for synthetic offsets and pipe status. The page retains each posted word
 * until this kernel drops the last reference to its description. */
export class KernelCells {
  private loaded: CellRelay | undefined

  constructor(
    private readonly emit: () => KernelEventSink | undefined,
    private readonly page: PageRequests,
    private readonly importRelay: () => Promise<typeof import("./cell-relay.js")> = () =>
      import("./cell-relay.js"),
  ) {}

  /** The relay, loaded on first use. */
  readonly server = memoizeLoad(async (): Promise<CellRelay> => {
    const { CellRelay } = await this.importRelay()
    this.loaded = new CellRelay({
      map: (cellId, installer) => this.request(cellId, installer),
    })
    return this.loaded
  })

  /**
   * The description that installed `cellId` is gone. A relay still loading needs no
   * word of it: an operation checks that its description is open before it maps the cell.
   */
  ended(descriptionId: bigint, cellId: string): void {
    this.loaded?.ended(descriptionId)
    this.release(cellId)
  }

  /** Release a cell without touching any live description mapping (e.g. redundant shared pipe cell). */
  release(cellId: string): void {
    this.emit()?.({ type: CellEventType.RELEASED, cellId })
  }

  private request(cellId: string, installer: number): Promise<SharedArrayBuffer | undefined> {
    return this.page.ask<SharedArrayBuffer>((request) => ({
      type: CellEventType.REQUEST,
      cellId,
      installer,
      request,
    }))
  }
}
