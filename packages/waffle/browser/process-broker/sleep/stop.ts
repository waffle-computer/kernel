import type { MainImage } from "../threads/main-launch.js"
import { revokeMainAttachments } from "../threads/main-revocation.js"
import { DetachWitness } from "../threads/attachments.js"
import {
  detachMainAttachments,
  settleMainUnmapping,
  stopMainUnproven,
  type MainStopHost,
} from "../threads/main-stop.js"
import { combineDrains } from "../workers/stop-drain.js"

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
  worker.retireWake()
  if (!worker.acquired) child.ticket!.abort()
  const [revoked] = await Promise.allSettled([
    revokeMainAttachments(child),
    // A relay that does not stop keeps its own memory. The program no longer needs it.
    child.notifications?.dispose().catch((error: unknown) => deps.host.report(error)),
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
  if (revoked.status === "rejected") throw revoked.reason
  if (routerFailed) throw new Error("Socket lane detach failed during sleep")
  return proven
}
