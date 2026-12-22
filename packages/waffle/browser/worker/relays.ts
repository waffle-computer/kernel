import type { VfsRuntimeClient } from "../../vfs/runtime-bridge.js"
import type { RelayedEndpointInstall } from "../../vfs/wasi/relayed-endpoints.js"

/**
 * Start loading the relays a process Worker installs before its first adoption. Every process may
 * adopt a relayed slot (a FIFO end, another lane's pipe end); thread and wake images
 * also adopt previously opened synthetic `/etc` files. The installer serves both.
 */
export async function loadRelays(
  fs: VfsRuntimeClient,
  needsSyntheticFiles: boolean,
): Promise<(...install: RelayedEndpointInstall) => void> {
  const endpoints = fs.relayedEndpoints()
  const syntheticFiles = needsSyntheticFiles ? fs.relayedSyntheticFiles() : undefined
  syntheticFiles?.catch(() => {})
  const installEndpoints = await endpoints
  const installSyntheticFiles = await syntheticFiles
  return (table, wait) => {
    installEndpoints(table, wait)
    installSyntheticFiles?.(table)
  }
}
