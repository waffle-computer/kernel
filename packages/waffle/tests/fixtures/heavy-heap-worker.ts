import { arm } from "./heavy-heap.js"
import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js"
import "../../browser/preview1-worker.js"

// A guest Worker whose sleep after an `fchdir` starts while its large heap is being collected. A
// guest with a small heap does that too, but hardly ever.

const { fchdir } = VfsWasiFileSystem.prototype

VfsWasiFileSystem.prototype.fchdir = function (handle) {
  const result = fchdir.call(this, handle)
  arm()
  return result
}
