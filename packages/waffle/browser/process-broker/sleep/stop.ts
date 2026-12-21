import type { ProcessContext, ProcessHandle } from "../../../proc/types.js"
import type { RuntimeChild } from "../image-records.js"
import type { MainImage } from "../threads/main-launch.js"
import { revokeMainAttachments, revokeMainAttachmentsNow } from "../threads/main-revocation.js"
import { DetachWitness } from "../threads/attachments.js"
import {
  detachMainAttachments,
  settleMainUnmapping,
  stopMainUnproven,
  type MainStopHost,
} from "../threads/main-stop.js"
import { combineDrains } from "../workers/stop-drain.js"

/** Keep exactly one set of supervisor revokers across all physical images of a generation. */
export function bindMainImage(
  context: ProcessContext,
  binding: NonNullable<RuntimeChild["binding"]>,
  disposeNetwork: (image: RuntimeChild) => void,
  stopWorker: (image: RuntimeChild) => Promise<void>,
  stopSleeper: (pid: number) => Promise<void> | undefined,
): ProcessHandle {
  context.registerRevocation(() => {
    if (binding.current) disposeNetwork(binding.current)
  })
  context.registerRevocation(() => binding.current?.output?.close())
  context.registerRevocation(() => {
    if (binding.current) revokeMainAttachmentsNow(binding.current)
  })
  return {
    terminate: () => (binding.current ? stopWorker(binding.current) : stopSleeper(context.pid)),
  }
}

function sleepDrain(deps: MainStopHost, child: MainImage) {
  const late = child.workerRecord?.late
  const owner = child.ownerImage
  const drain =
    owner === undefined ? undefined : deps.host.processOwnerImageDrain(owner, () => true)
  if (!late?.length) return drain
  child.workerRecord!.late = []
  return combineDrains(late, drain)
}

/** The logical task stays alive. In particular, never revoke its filesystem or release its locks. */
export async function stopSleepImage(deps: MainStopHost, child: MainImage): Promise<boolean> {
  child.sleepDetach = true
  child.stopped = true
  child.companionResponder?.close()
  child.continuationPin?.release()
  deps.pipeReturns.imageStopping(child.identity.rootPid, child.directoryToken)
  const worker = child.workerImage!
  worker.retireUnstarted()
  if (!worker.acquired) child.ticket!.abort()
  const settled = await Promise.allSettled([
    revokeMainAttachments(child),
    child.notifications?.dispose(),
  ])
  child.output?.retire()
  deps.terminalOutputs.service(child.identity.rootPid)
  if (!worker.posted) {
    detachMainAttachments(child, DetachWitness.UNPOSTED)
    child.threadPark?.abortUnposted()
  }
  try {
    // A committed sleeper sends SLEEP_EXITED on its own channel. Let it unwind without SIGKILL.
    await worker.terminate(Boolean(child.sleepWake), undefined, () => {}, sleepDrain(deps, child))
  } catch (error) {
    worker.stopFailed([error])
    deps.directories.stopped(child.identity.directory, child.directoryToken, false)
    stopMainUnproven(deps, child)
    throw error
  }
  const proven = await worker.exitProof()
  await settleMainUnmapping(deps, child, true)
  const routerFailed = child.socketLane?.routerFailed
  // The last mapper proof is in. No attachment closure may keep the old VFS identity
  // reachable from the page while the kernel recycles its backing.
  child.attachments = undefined
  child.socketLane = undefined
  child.companionResponder = undefined
  child.notifications = undefined
  child.output = undefined
  child.threadPark = undefined
  child.ticket = undefined
  const failure = settled.find((result) => result.status === "rejected")
  if (failure) throw failure.reason
  if (routerFailed) throw new Error("Socket lane detach failed during sleep")
  return proven
}
