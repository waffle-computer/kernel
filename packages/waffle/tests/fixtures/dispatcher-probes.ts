import type { FsContextTable } from "../../vfs/kernel/process-table.js"
import type { VfsKernelDispatcher as KernelDispatcher } from "../../vfs/transport/kernel-dispatcher.js"
import type { LaneSupervisor } from "../../vfs/transport/supervisor.js"
import type { CallerContext } from "../../vfs/types.js"

// Test-only views into a kernel dispatcher's private state. Production code reaches the same
// state through lane attachment and process exit, never through these helpers.

function processTableOf(dispatcher: KernelDispatcher): FsContextTable {
  return Reflect.get(dispatcher, "processTable") as FsContextTable
}

/** Exit `contextKey`: retire its lanes, release its POSIX locks, and close its descriptors. */
export function closeProcess(dispatcher: KernelDispatcher, contextKey: number): Promise<void> {
  return processTableOf(dispatcher).exitProcess(contextKey)
}

export function openFdCount(dispatcher: KernelDispatcher, contextKey: number): number {
  return processTableOf(dispatcher).getProcess(contextKey)?.fds.size ?? 0
}

export function activeScratchBytes(dispatcher: KernelDispatcher): number {
  return (Reflect.get(dispatcher, "scratchBudget") as { usedBytes: number }).usedBytes
}

/** Change `contextKey`'s kernel-owned credentials and bump the namespace epoch, as lane admission does. */
export function setProcessCaller(
  dispatcher: KernelDispatcher,
  contextKey: number,
  caller: CallerContext,
): void {
  const table = processTableOf(dispatcher)
  const normalized = { ...caller, contextKey, groups: caller.groups?.slice() }
  if (table.getProcess(contextKey)) table.setCaller(contextKey, normalized)
  else table.ensureProcess(normalized)
  ;(Reflect.get(dispatcher, "supervisor") as LaneSupervisor).bumpNamespaceEpoch()
}

/** Thread-cancel hooks registered for `contextKey`'s lane `laneId`; an attached lane holds exactly one. */
export function laneCancelHookCount(
  dispatcher: KernelDispatcher,
  contextKey: number,
  laneId: number,
): number {
  return processTableOf(dispatcher).getProcess(contextKey)?.threadCancels.get(laneId)?.size ?? 0
}
