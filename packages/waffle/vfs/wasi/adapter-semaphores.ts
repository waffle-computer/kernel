import { EBADF } from "../../core/control/errno.js"
import type { FileHandle, SemaphoreFileSystem } from "../../core/filesystem.js"
import { isVfsErrnoError } from "../errno.js"
import type { TerminalReply } from "../transport/guest-client-encoding.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import {
  guestSemAttachSync,
  guestSemDetachSync,
  guestSemPostSync,
  guestSemTakeSync,
  guestSemValueSync,
} from "../transport/guest-client-semaphores.js"
import { posixToWasiErrno } from "./errno-map.js"

type SemaphoreReply = { readonly errno: number; readonly res: number }

/** Run one request, with its failure as a WASI errno. */
function call(request: () => TerminalReply): SemaphoreReply {
  try {
    const reply = request()
    return { errno: reply.errno && posixToWasiErrno(reply.errno), res: Number(reply.res) }
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    return { errno: posixToWasiErrno(error.errno), res: 0 }
  }
}

export function createVfsSemaphoreAdapter(
  client: VfsGuestClient,
  openFd: (handle: FileHandle) => number | null,
): SemaphoreFileSystem {
  return {
    attach(handle) {
      const fd = openFd(handle)
      if (fd === null) return { error: EBADF }
      const { errno, res } = call(() => guestSemAttachSync(client, fd))
      return errno ? { error: errno } : { id: res }
    },
    detach: (id) => call(() => guestSemDetachSync(client, id)).errno,
    take: (id, watchToken) => call(() => guestSemTakeSync(client, id, watchToken)).errno,
    post: (id) => call(() => guestSemPostSync(client, id)).errno,
    value(id) {
      const { errno, res } = call(() => guestSemValueSync(client, id))
      return errno ? { error: errno } : { value: res }
    },
  }
}
