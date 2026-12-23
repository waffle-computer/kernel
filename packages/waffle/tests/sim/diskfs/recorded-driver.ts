import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import type { DiskHistory } from "./oracle/history.js"
import { RecordedVolume } from "./oracle/recorded-volume.js"
import { AnswerSweep, type SweepSetup } from "./sweep/answer-sweep.js"
import { sweepDriver } from "./sweep/sweep-driver.js"

/** Other reads of the kernel. Only the pages see what it makes of them. */
const KERNEL_READS = [
  "readlink",
  "readRange",
  "readDirectory",
  "readPages",
  "captureRevision",
  "releaseRevision",
] as const satisfies readonly (keyof DiskfsDriver)[]

/** `driver` as its class defines it, whatever replaces its methods later. */
function shippedMethods(driver: DiskfsDriver): DiskfsDriver {
  return new Proxy(driver, {
    get(target, key) {
      const owner = key in DiskfsDriver.prototype ? DiskfsDriver.prototype : target
      const value: unknown = Reflect.get(owner, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * Write every change, sync and lookup of `driver` into `history`, whoever asks for it. The kernel host
 * finds its volume by identity, so the driver itself has to carry the recording.
 */
export function recordDriver(driver: DiskfsDriver, history: DiskHistory, sweep?: SweepSetup): void {
  const shipped = shippedMethods(driver)
  const answering = sweep ? sweepDriver(shipped, new AnswerSweep(sweep)) : shipped
  const volume = new RecordedVolume(answering, history)
  if (sweep) for (const read of KERNEL_READS) Object.assign(driver, { [read]: answering[read] })
  driver.apply = (_caller, tx) => volume.apply(tx)
  driver.lookup = (caller, parent, name) => volume.lookup(parent, name, caller)
  driver.getattr = (caller, inode) => volume.getattr(inode, caller)
  driver.sync = (...args) => volume.sync(...args)
  driver.retainOpen = (inode) => volume.retainOpen(inode)
  driver.releaseOpen = (inode) => volume.releaseOpen(inode)
  driver.openFileStage = (options) => volume.openFileStage(options)
  driver.appendFileStage = (stage, chunk) => volume.appendFileStage(stage, chunk)
  driver.abortFileStage = (stage) => volume.abortFileStage(stage)
  driver.commitFileStage = (...args) => volume.commitFileStage(...args)
  driver.commitCompleteFile = (...args) => volume.commitCompleteFile(...args)
  driver.replaceContentFromStage = (...args) => volume.replaceContentFromStage(...args)
  driver.replaceContentComplete = (...args) => volume.replaceContentComplete(...args)
  driver.replaceSymlinkWithReceipt = (...args) => volume.replaceSymlinkWithReceipt(...args)
  driver.publishSealedTree = (...args) => volume.publishSealedTree(...args)
  driver.unpublishSealedTree = (...args) => volume.unpublishSealedTree(...args)
}
