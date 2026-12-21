import {
  commitDirectoryAdmission,
  directoryAdmissionVersion,
  directoryReaperPid,
} from "../../../proc/directory.js"
import { epochAdmits } from "../../../proc/directory/arbiter.js"
import { publishSelected, readOutcome } from "../../../proc/outcome.js"
import { ExecutionKind, type ResolvedExecutable } from "../../../proc/registry.js"
import {
  ImagePhase,
  type ExecCaller,
  type ProcessTable,
  type ReplacementAdmission,
} from "../../../proc/table.js"
import { ProcessErrno, ProcessError } from "../../../proc/types.js"
import {
  workerProcessDirectoryId,
  workerProcessState,
  type WorkerProcessTransport,
} from "../../../proc/worker-client.js"
import type { ProcessFilesystem } from "../contracts.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type { RootDirectories } from "../root-directories.js"
import type { PageThreads } from "../threads/component.js"

export interface ExecReplacementHost {
  readonly children: ReadonlyMap<number, RuntimeChild>
  readonly table: ProcessTable
  readonly filesystem: ProcessFilesystem
  readonly rootDirectories: RootDirectories
  readonly threads: PageThreads
  readonly host: ImageHost
  currentChild(child: RuntimeChild): boolean
  stopFormerMain(child: RuntimeChild): Promise<void>
}

export function canExecImage(
  deps: Pick<
    ExecReplacementHost,
    "children" | "table" | "filesystem" | "rootDirectories" | "currentChild"
  >,
  transport: WorkerProcessTransport,
  caller?: ExecCaller,
): boolean {
  const pid = transport.pid
  const child = deps.children.get(pid)
  if (child?.workerImage?.acquired !== true || child.generation !== caller?.generation) return false
  if (child.sharedGuest && !deps.filesystem.endLane) return false
  const record = deps.table.get(pid)
  if (record?.processKind !== "process" || !deps.currentChild(child)) return false
  if (child.stopped || child.stopping || child.failed || child.replacing) return false
  if (!deps.filesystem.revokeLane || !deps.filesystem.retirePredecessor) return false
  const directories = deps.rootDirectories
  const rootTransport = directories.transportFor(pid)
  const isBootRoot =
    rootTransport !== undefined && directoryReaperPid(rootTransport.directory) !== 0
  if (
    !isBootRoot &&
    (rootTransport || directories.reserved(pid) || directories.hasAllocation(pid))
  ) {
    return false
  }
  const image = record.image
  if (image.phase !== ImagePhase.CURRENT || child.generation !== transport.generation) return false
  if (image.request?.worker) return false
  return workerProcessDirectoryId(child.transport) === workerProcessDirectoryId(transport)
}

function closeReplacementGroup(
  host: ImageHost,
  child: RuntimeChild,
  resolved: ResolvedExecutable,
): { rollback(): void } | undefined {
  if (!child.group) return
  if (resolved.kind !== "module" || resolved.execution?.kind !== ExecutionKind.HOST) {
    throw new ProcessError(ProcessErrno.NOTSUP, "shared caller requires a bound host-only target")
  }
  const directory = child.transport.directory
  const version = directoryAdmissionVersion(directory)
  host.checkGroupIntents(child.context.pid, child.identity.directory, directory)
  commitDirectoryAdmission(directory, version)
  return child.group.closeAdmission()
}

export function commitImageReplacement(
  deps: ExecReplacementHost,
  pid: number,
  generation: number,
  resolved: ResolvedExecutable,
  caller: ExecCaller | undefined,
  threadCpuMicros: number,
): ReplacementAdmission {
  const child = deps.children.get(pid)
  if (
    !child ||
    child.generation !== generation ||
    !caller ||
    !canExecImage(deps, child.transport, caller)
  ) {
    throw new ProcessError(ProcessErrno.NOTSUP, "replacement lost its owned source image")
  }
  const membership = closeReplacementGroup(deps.host, child, resolved)
  const state = workerProcessState(child.transport)
  return {
    rollback: () => membership?.rollback(),
    sealed: () => !epochAdmits(state.signals.arbiter, state.imageAdmission, generation),
    seal: async () => {
      await deps.host.sealExec(pid, generation, caller.key, threadCpuMicros)
      if (readOutcome(child.context.outcome)) return
      child.replacing = true
      const shared = child.sharedGuest
      if (!shared) return
      shared.backing.seal()
      shared.sealed = true
    },
    stopSiblings: async () => {
      deps.threads.cancel(child)
      if (!child.sharedGuest?.workers.size) return
      try {
        await deps.threads.stopSiblings(child, caller.key, () => deps.stopFormerMain(child))
      } finally {
        // A signal may have selected the outcome in a sibling just before its Worker stopped.
        // Its output has drained and no completion message can still arrive.
        if (deps.currentChild(child) && publishSelected(child.context.outcome)) {
          child.sharedGuest.ended = true
        }
      }
    },
  }
}
