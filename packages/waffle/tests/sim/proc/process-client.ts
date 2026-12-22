import type { SharedControlAllocator } from "../../../memory/control.js"
import { DescriptorTable } from "../../../core/descriptors.js"
import { createRuntimeTerminalCodec } from "../../../browser/runtime-terminals.js"
import type { RuntimeWorkerHost } from "../../../browser/worker/contracts.js"
import { processBindingOptions } from "../../../browser/worker/process-bindings.js"
import { createFilesystemDescriptorCodec } from "../../../proc/filesystem-codec.js"
import { SignalClaim } from "../../../proc/signals.js"
import {
  ownerAttachmentPort,
  WorkerProcessClient,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
} from "../../../proc/worker-client.js"
import { WorkerPipeHost } from "../../../proc/worker-pipes.js"
import type { ProgramImage } from "./program-image.js"

type BindingOptions = Parameters<typeof processBindingOptions>[0]

const MODULES = {
  WorkerPipeHost,
  createFilesystemDescriptorCodec,
  createRuntimeTerminalCodec,
  workerProcessPipeRegistry,
  workerProcessTtyTable,
  ownerAttachmentPort,
}

/** What a program uses to start, signal and wait for processes, with the descriptors it inherited. */
export interface ProcessAccess {
  readonly client: WorkerProcessClient
  readonly descriptors: DescriptorTable
}

/** Connect an image as `browser/worker.ts` does. Its descriptor table stays out of the kernel. */
export function connectProcess(
  image: ProgramImage,
  postMessage: RuntimeWorkerHost["postMessage"],
  allocateShared: SharedControlAllocator,
): ProcessAccess {
  const { request, fs, park } = image
  const descriptors = new DescriptorTable()
  const client: WorkerProcessClient = new WorkerProcessClient(
    processBindingOptions(
      {
        fs,
        transport: request.runtimeProcess!,
        // Of the whole program interface, only its descriptors are asked for.
        wasi: { descriptors } as BindingOptions["wasi"],
        executor: {},
        hostOutput: undefined,
        output: () => 0,
        cancellation: new AbortController(),
        allocateShared,
        controlGrant: request.controlGrant,
        postMessage,
        checkActive: () => image.checkAlive(),
        park,
        onThreadSpawn: () => {},
        processOwner: request.processOwner!,
        signalClaim: SignalClaim.MAIN,
        ttyTransport: () => client.ttyTransport(),
      },
      MODULES,
    ),
  )
  client.installBindings()
  return { client, descriptors }
}
