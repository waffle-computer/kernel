import type { RestorePayload } from "../../../proc/owner/service-messages.js"
import type { ResolvedExecutable } from "../../../proc/registry.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { sharedMemoryModuleDeclaration } from "../../../memory/declarations.js"
import type { RuntimeChild } from "../image-records.js"
import { inPlaceAttachShapes, type MainImageLauncher } from "../threads/main-launch.js"
import type { WorkerAdmissions } from "../worker-plan.js"
import type { BrowserProcessBrokerOptions } from "../contracts.js"
import type { SocketLaneManager } from "../socket-lanes.js"
import { participates } from "../threads/sleep-control.js"

export class MainLaunchPlan {
  constructor(
    private readonly options: Pick<
      BrowserProcessBrokerOptions,
      "registry" | "processesPrivate" | "activateSocketRouter"
    >,
    private readonly admissions: WorkerAdmissions,
    private readonly children: ReadonlyMap<number, RuntimeChild>,
    private readonly sockets: SocketLaneManager,
    private readonly main: MainImageLauncher,
  ) {}

  private parent(key: number) {
    for (const child of this.children.values()) if (child.ownerImage === key) return child
  }

  beforeSpawn(
    transport: WorkerProcessTransport,
    payload: RestorePayload,
    restore: boolean,
    prepared?: ResolvedExecutable,
  ) {
    if (!this.options.processesPrivate?.()) return
    const executable = payload.request.executable
    if (prepared && (!prepared.module || !prepared.execution?.preview1)) return
    let module = prepared?.module
    if (restore) {
      const parent = this.parent(payload.sourceImage)
      if (!parent || parent.sharedGuest) return
      module = parent.context.module
    }
    if (!this.admissions.active && !(module && participates(module))) return
    if (!module && !this.options.registry.mayLaunchBuiltinPreview1(executable, transport.cwd))
      return
    if (module && sharedMemoryModuleDeclaration(module)) return
    return this.reserve(transport, executable, module, restore, false)
  }

  reserve(
    transport: WorkerProcessTransport,
    executable: string,
    module: WebAssembly.Module | undefined,
    restore: boolean,
    wake: boolean,
    signal?: AbortSignal,
  ) {
    // A last writer can sleep while this plan waits. Count the possible new order word.
    const attachShapes = inPlaceAttachShapes({
      hasOwner: true,
      hasTerminalBudget: false,
      needsNotifications: true,
      needsSocketLane: module
        ? this.sockets.needsLane(module, transport)
        : Boolean(this.options.activateSocketRouter),
    })
    return this.admissions.admitBeforeAttach(transport, executable, {
      module,
      attachShapes,
      sleepControl: !module || participates(module),
      companion: module && this.main.planCompanion(module),
      restore,
      wake,
      signal,
    })
  }
}
