import "../../browser/fs-worker.js"
import { DISKFS_OPFS_ROOT } from "../../vfs/diskfs/opfs-layout.js"

if (self.location.hash === "#opfs-io") {
  const channelName = new URL(self.location.href).searchParams.get("channel")
  if (!channelName) throw new Error("Missing test observation channel")
  const channel = new BroadcastChannel(channelName)
  const originalGetDirectoryHandle = FileSystemDirectoryHandle.prototype.getDirectoryHandle
  FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (
    this: FileSystemDirectoryHandle,
    name: string,
    options?: FileSystemGetDirectoryOptions,
  ) {
    if (this.name === DISKFS_OPFS_ROOT) {
      channel.postMessage({ name, at: performance.timeOrigin + performance.now() })
    }
    return originalGetDirectoryHandle.call(this, name, options)
  }
}
