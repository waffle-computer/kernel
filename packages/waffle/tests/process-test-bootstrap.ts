import { standaloneRuntimeProcess } from "./fixtures/standalone-runtime-process.js"
import { assert } from "./process-test-worker.js"
import { bootstrap, RuntimeWorkerSignal, type RuntimeWorkerMessage } from "../browser/worker.js"
import type { WorkerProcessClient } from "../proc/worker-client.js"
import {
  allocateVfsIdentity,
  createIdentityAllocator,
  createOwnerStatesBuffer,
  type VfsConnection,
  type VfsIdentity,
} from "../vfs/runtime-bridge.js"

export function createFilesystemIdentity(): VfsIdentity {
  return allocateVfsIdentity({
    allocator: createIdentityAllocator(),
    ownerEpoch: 1,
    rootRevocation: new SharedArrayBuffer(4),
    ownerStates: createOwnerStatesBuffer(),
  })
}

function connectFilesystemIdentity(identity: VfsIdentity): {
  readonly client: VfsConnection
  readonly server: VfsConnection
} {
  const channel = new MessageChannel()
  return {
    client: { ...identity, port: channel.port2 },
    server: { ...identity, port: channel.port1 },
  }
}

/** Stop in setup before WASI preopens: this tests the real bootstrap's checkActive
 * closure without a filesystem service or an emulated Worker/Atomics implementation.
 * `signalProcess` ends the process with signal 9 through the caller's own state. This module has its
 * own copy of the process code, which shares the process's memory but not the caller's objects.
 * @browserEntry Called outside the import graph by the test Worker. */
export async function bootstrapCheckActive(client: WorkerProcessClient, signalProcess: () => void) {
  const connection = connectFilesystemIdentity(createFilesystemIdentity())
  const messages: RuntimeWorkerMessage[] = []
  let live = false,
    signal = 0
  try {
    await bootstrap(
      {
        controlGrant: { kind: "unbounded" },
        module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])),
        args: [],
        env: {},
        filesystem: connection.client,
        runtimeProcess: standaloneRuntimeProcess(client.options.transport),
      },
      {
        setup(context) {
          context.checkActive()
          live = true
          signalProcess()
          try {
            context.checkActive()
          } catch (error) {
            if (!(error instanceof RuntimeWorkerSignal)) throw error
            signal = error.signal
          }
          assert(signal === 9, "bootstrap checkActive must observe the terminal signal")
          context.finish({ code: 0 })
        },
        run() {
          throw new Error("bootstrap active-check fixture must stop before guest instantiation")
        },
      },
      {
        crossOriginIsolated,
        postMessage(message) {
          messages.push(message)
        },
      },
    )
    const terminal = messages.filter(
      (message) =>
        message.type === "exit" || message.type === "error" || message.type === "cleanup-error",
    )
    assert(
      terminal.length === 1 && terminal[0]!.type === "exit" && terminal[0]!.code === 137,
      `bootstrap must retain the signaled winner: ${JSON.stringify(terminal)}`,
    )
    // Setup precedes the bootstrap's WorkerProcessClient allocation. Publish through
    // the fixture client so the untouched page broker owns normal host completion.
    client.exit({ kind: "exited", code: 0 })
    return { live, signal }
  } finally {
    connection.client.port.close()
    connection.server.port.close()
  }
}
