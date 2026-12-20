import { controlLoad } from "../../../proc/control.js"
import {
  collectDirectoryJob,
  collectDirectoryProcess,
  directoryGroups,
  directoryProcesses,
  isCollectedProcess,
} from "../../../proc/directory.js"
import type { ProcessSupervisor } from "../../../proc/supervisor.js"
import type { WorkerProcessBroker } from "../../../proc/worker-broker.js"
import { workerProcessState, type WorkerProcessTransport } from "../../../proc/worker-client.js"
import { filesystemIdentity } from "../descriptor-transport.js"
import type { VfsIdentity as FilesystemIdentity } from "../../../vfs/runtime-bridge.js"

type BootChild = ReturnType<typeof directoryProcesses> extends Generator<infer T> ? T : never
type BootGroup = ReturnType<typeof directoryGroups> extends Generator<infer T> ? T : never

export interface BootCleanupHost {
  readonly transport: WorkerProcessBroker
  readonly supervisor?: ProcessSupervisor
  readonly checkCommandCleanup: (root: WorkerProcessTransport, mayCollect: boolean) => boolean
  readonly hasActiveRootWork: (pid: number) => boolean
}

export interface BootRetirementHost {
  readonly currentTransport: (
    pid: number,
    fallback: WorkerProcessTransport,
  ) => WorkerProcessTransport
  readonly observationJoin: (pid: number) => Promise<void> | undefined
  readonly quiesceProcess: (pid: number) => void | Promise<void>
  readonly retireProcess: (pid: number) => Promise<void>
  readonly rootExit: (pid: number, code: number) => Promise<void>
  readonly rootStopped: (pid: number) => void
  readonly lanesStopped: (pid: number, identity: FilesystemIdentity, proven: boolean) => void
  readonly pumpPipes: () => void
}

function tryCollectBootChild(
  directory: SharedArrayBuffer,
  child: BootChild,
  transport: WorkerProcessBroker,
): boolean {
  try {
    if (controlLoad(child.confirmed, 0) === 0 || controlLoad(child.jobConfirmed, 0) === 0) {
      return false
    }
    collectDirectoryProcess({ directory, slot: child.slot, pid: child.pid })
    transport.reconcileAutoReaped(child.pid, 0)
    return true
  } catch (error) {
    if (isCollectedProcess(error)) return true
    throw error
  }
}

function collectBootChildren(
  root: WorkerProcessTransport,
  transport: WorkerProcessBroker,
): boolean {
  let remaining = false
  for (const child of directoryProcesses(root.directory)) {
    if (child.pid === root.pid) continue
    if (tryCollectBootChild(root.directory, child, transport)) continue
    remaining = true
  }
  return remaining
}

function tryCollectBootJob(
  directory: SharedArrayBuffer,
  supervisor: ProcessSupervisor,
  group: BootGroup,
): void {
  try {
    if (supervisor.job(group.id)) {
      supervisor.reapShutdownJob(group.id)
      return
    }
    if (controlLoad(group.pending) === 0) collectDirectoryJob(directory, group.slot, group.id)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function collectBootJobs(
  root: WorkerProcessTransport,
  ownJob: number,
  supervisor: ProcessSupervisor | undefined,
): void {
  if (!supervisor) return
  for (const group of directoryGroups(root.directory)) {
    if (group.id === ownJob) continue
    tryCollectBootJob(root.directory, supervisor, group)
  }
}

/** Collects completed boot children and jobs and reports whether the boot root is ready to retire. */
export function checkBootRootCleanup(root: WorkerProcessTransport, host: BootCleanupHost): boolean {
  const remainingChildren = collectBootChildren(root, host.transport)
  const rootState = workerProcessState(root)
  collectBootJobs(root, rootState.job, host.supervisor)
  const cleanupReady = host.checkCommandCleanup(root, true)
  host.supervisor?.checkProcessRetirement(root.pid)
  if (!cleanupReady || remainingChildren) return false
  if (controlLoad(rootState.confirmed, 0) === 0) return false
  return !host.hasActiveRootWork(root.pid)
}

/** Quiesces, retires, and releases lanes for a boot root after shutdown completes. */
export async function retireBootRootProcess(
  root: WorkerProcessTransport,
  host: BootRetirementHost,
): Promise<void> {
  const observation = host.observationJoin(root.pid)
  const currentTransport = host.currentTransport(root.pid, root)
  await host.quiesceProcess(root.pid)
  await host.retireProcess(root.pid)
  await host.rootExit(root.pid, 0)
  host.rootStopped(root.pid)
  host.lanesStopped(root.pid, filesystemIdentity(currentTransport), true)
  if (currentTransport !== root) {
    host.lanesStopped(root.pid, filesystemIdentity(root), true)
  }
  await observation
  host.pumpPipes()
}
