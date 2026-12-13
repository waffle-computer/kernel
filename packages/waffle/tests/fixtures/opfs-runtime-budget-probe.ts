import assert from "node:assert/strict"
import { MAX_RUNTIME_OPFS_HANDLES } from "../../vfs/diskfs/opfs-messages.js"
import {
  configureRuntimeOpfsHandleBudget,
  runtimeOpfsIoHost,
} from "../../vfs/worker/opfs-io-host.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import { testOpfsWorker } from "./opfs-worker.js"

for (const invalid of [1, 2.5, 65])
  assert.throws(
    () => configureRuntimeOpfsHandleBudget(invalid),
    (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EINVAL,
  )

configureRuntimeOpfsHandleBudget(MAX_RUNTIME_OPFS_HANDLES)
assert.throws(
  () => configureRuntimeOpfsHandleBudget(32),
  (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EBUSY,
)

const first = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker })
const second = runtimeOpfsIoHost.owner({ opfsIo: testOpfsWorker, limit: 32 })
try {
  assert.equal((await first.open(40)).maxHandles, 40)
  assert.equal((await second.open(26)).maxHandles, 26)
  assert.equal(runtimeOpfsIoHost.reservedHandles, MAX_RUNTIME_OPFS_HANDLES)
  assert.equal(first.reservedHandles, 38)
  await assert.rejects(
    second.open(7),
    (error: unknown) => error instanceof VfsErrnoError && error.errno === Errno.EMFILE,
  )
} finally {
  await first.stop(false)
  await second.stop(false)
}
