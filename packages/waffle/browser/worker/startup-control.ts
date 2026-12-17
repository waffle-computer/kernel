import type { NotificationConnection } from "../notification-relay.js"
import { NotificationWaitScope } from "../notification-wait.js"
import type { VfsRuntimeClient as FilesystemClient } from "../../vfs/runtime-bridge.js"

/**
 * An image's startup cancellation. Closing its notification channel aborts the startup, and
 * `startupCancelled` settles for whatever startup step is waiting.
 */
export function startupControl(
  connection: NotificationConnection | undefined,
  fs: FilesystemClient,
) {
  const cancellation = new AbortController()
  const notifications = connection ? new NotificationWaitScope(connection, fs) : undefined
  let cancelStartup!: () => void
  const startupCancelled = new Promise<void>((resolve) => {
    cancelStartup = resolve
  })
  void notifications?.closed.then(() => {
    cancellation.abort()
    cancelStartup()
  })
  return { cancellation, notifications, startupCancelled, cancelStartup }
}
