import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import type { DiskHistory } from "./oracle/history.js"
import { RecordedVolume } from "./oracle/recorded-volume.js"

/** `driver` as its class defines it, whatever replaces its methods later. */
function shippedMethods(driver: DiskfsDriver): DiskfsDriver {
  return new Proxy(driver, {
    get(target, key) {
      const value: unknown = Reflect.get(DiskfsDriver.prototype, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/**
 * Write every change and sync of `driver` into `history`, whoever asks for it. The kernel host
 * finds its volume by identity, so the driver itself has to carry the recording.
 */
export function recordDriver(driver: DiskfsDriver, history: DiskHistory): void {
  const shipped = shippedMethods(driver)
  const volume = new RecordedVolume(shipped, history)
  driver.apply = (_caller, tx) => volume.apply(tx)
  driver.sync = async (through, writeWatermark) => {
    if (!writeWatermark) return volume.sync()
    // A synchronous write waits for its own epoch, so its receipt promises no more than it says.
    const receipt = await shipped.sync(through, writeWatermark)
    history.acknowledge(receipt)
    return receipt
  }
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
