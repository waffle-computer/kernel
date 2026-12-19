import type { DescriptorTable } from "../../core/descriptors.js"
import type { DescriptorControl } from "../../core/filesystem.js"
import { installRelayedPipes, type RelayedPipeWait } from "../../core/relay/pipe.js"
import type { VfsGuestClient } from "../transport/guest-client.js"
import type { VfsConnection } from "../runtime-bridge.js"
import { DirectPipeCache } from "./direct-pipe-cache.js"
import { endpointRelayClient } from "./endpoint-relay-client.js"

/** What a lane's relayed pipe ends need: the table that adopts them and how they wait. */
export type RelayedEndpointInstall = [table: DescriptorTable, wait: RelayedPipeWait]

/**
 * Install the launch views before adopting slots. Later offers share the same cache.
 * The kernel holds every reference and handles misses, FIFO operations and blocking calls.
 */
export function installRelayedEndpoints(
  client: VfsGuestClient,
  control: DescriptorControl,
  connection: VfsConnection,
  table: DescriptorTable,
  wait: RelayedPipeWait,
): void {
  const direct = new DirectPipeCache(
    connection.attachGeneration,
    connection.bootstrapClaim,
    wait.threaded,
  )
  const initial = connection.initialPipeMaps
  if (initial) {
    for (let i = 0; i < initial.length; i++) direct.receive(initial[i])
  }
  client.listenForPipeMaps(
    (data) => direct.receive(data),
    () => direct.clear(),
  )
  installRelayedPipes(table, endpointRelayClient(client, control, direct), wait)
}
