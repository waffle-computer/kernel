import { isSlotRelayedEndpoint } from "../../core/descriptor-adopt.js"
import { WasiExit, type Wasi } from "../../core/index.js"
import type { Descriptor, DescriptorTable } from "../../core/descriptors.js"
import { descriptorSlotIncarnation, descriptorSlotDescId } from "../../core/descriptor-binding.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_FD_WRITE } from "../../core/rights.js"
import {
  HostStreamUnit,
  DeviceEndpoint,
  deviceKindOf,
  deviceUnitOf,
  runtimeTerminalOf,
  SlotKind,
} from "../../core/slot-kind.js"
import { SLOT_CLOSED } from "../../core/slot-closed.js"
import { EBADF, EAGAIN, ENOTSUP } from "../../core/control/errno.js"
import { DiagnosticDeadline } from "../../core/control/diagnostic.js"
import type { TerminalOutputWriter } from "../terminal-output.js"
import type { RuntimeWorkerMessage } from "./contracts.js"
import {
  typedArrayLength,
  reflectApply,
  typedArraySubarray,
  encodeUtf8Text,
  BigIntConstructor,
  NumberConstructor,
  PromiseConstructor,
  scheduleTimeout,
} from "../../proc/intrinsics.ts"
import type { SharedSlotSnapshot } from "../../vfs/kernel/slot-table.js"
import {
  ENDPOINT_TRY,
  EndpointIoOp,
  FcntlFdCmd,
  MAX_FRAMED_WRITE_BYTES,
  LANE_PAYLOAD_BYTES,
  VfsOpcode,
} from "../../vfs/transport/lane-layout.js"
import { posixToWasiErrno } from "../../vfs/wasi/errno-map.js"
import type { VfsRuntimeClient } from "../../vfs/runtime-bridge.js"
import { drainWithin } from "../diagnostic.js"
import { diagnosticStream } from "../guarded-stream.js"
import { diagnosticOutput, type DiagnosticOutput } from "./stdio.js"
import { describeWorkerError, type cleanupReport } from "./completion.js"
import { writeWorkerFile } from "./job-stop.js"

const STDERR = 2
const writeGrant = [
  { __proto__: null, fd: STDERR, right: RIGHT_FD_WRITE, anyOf: false, inheriting: false },
]

interface DiagnosticSink {
  table: DescriptorTable
  fs: VfsRuntimeClient
  deadline: DiagnosticDeadline
  terminal?: (slot: SharedSlotSnapshot, data: Uint8Array) => number
  output?: DiagnosticOutput
  pendingLanding?: boolean
  defaultTarget?: ((entry: Descriptor) => 1 | 2 | undefined) | undefined
}

function localWriter(
  { table, fs, deadline, defaultTarget, output }: DiagnosticSink,
  entry: Descriptor | undefined,
) {
  const resource = entry?.resource
  const stream =
    resource &&
    resource.kind !== NodeKinds.FILE &&
    resource.kind !== NodeKinds.DIRECTORY &&
    resource.kind !== NodeKinds.PATH
      ? diagnosticStream(resource)
      : undefined
  const target = entry && defaultTarget?.(entry)
  const offer = stream?.tryWrite
  return (data: Uint8Array) => {
    if (fs.revoked) throw new WasiExit(1)
    if (
      !entry ||
      !resource ||
      table.peek(STDERR) !== entry ||
      entry.resource !== resource ||
      !(entry.rightsBase & RIGHT_FD_WRITE)
    )
      return -EBADF
    if (resource.kind === NodeKinds.FILE) return writeWorkerFile(fs, resource, data, true)
    if (resource.kind === NodeKinds.PATH || resource.kind === NodeKinds.DIRECTORY) return -EBADF
    if (target) return output?.(target, data) ?? -ENOTSUP
    deadline.writingStream = true
    try {
      return offer ? reflectApply(offer, stream, [[data]]) : -ENOTSUP
    } finally {
      deadline.writingStream = false
    }
  }
}

function boundStream(
  sink: DiagnosticSink,
  slot: SharedSlotSnapshot,
  entry: Descriptor | undefined,
) {
  if (
    slot.kind === SlotKind.DEVICE &&
    deviceKindOf(slot.endpointId) === DeviceEndpoint.HOST_STREAM &&
    deviceUnitOf(slot.endpointId) !== HostStreamUnit.OPAQUE
  ) {
    const dest = runtimeTerminalOf(deviceUnitOf(slot.endpointId))
    if (!dest || !dest.target) return () => -EBADF
    const target = dest.target
    return (data: Uint8Array) => sink.output?.(target, data) ?? -ENOTSUP
  }
  if (
    entry &&
    descriptorSlotIncarnation(entry) === slot.slotIncarnation &&
    descriptorSlotDescId(entry) === slot.descId &&
    !isSlotRelayedEndpoint(entry.resource)
  )
    return localWriter(sink, entry)
  if (slot.kind !== SlotKind.PIPE) return () => -EBADF
  return (data: Uint8Array) => {
    const part = typedArraySubarray(data, 0, LANE_PAYLOAD_BYTES)
    const reply = sink.fs.client.invokeSync(
      VfsOpcode.ENDPOINT_IO,
      EndpointIoOp.WRITE,
      BigIntConstructor(STDERR),
      0n,
      BigIntConstructor(slot.slotIncarnation) | ENDPOINT_TRY,
      part,
    )
    if (reply.errno) {
      sink.deadline.refused()
      return -posixToWasiErrno(reply.errno)
    }
    const count = NumberConstructor(reply.res)
    if (count < 0) sink.deadline.refused()
    if (count === 0 || count > typedArrayLength(part))
      sink.deadline.quarantine("invalid diagnostic endpoint count")
    return count
  }
}

function sameSlot(before: SharedSlotSnapshot, after: SharedSlotSnapshot): boolean {
  return (
    before.kind === after.kind &&
    before.slotIncarnation === after.slotIncarnation &&
    before.descId === after.descId &&
    before.generation === after.generation &&
    before.endpointId === after.endpointId
  )
}

function kernelWriter(sink: DiagnosticSink, slot: SharedSlotSnapshot) {
  const { fs, deadline, table } = sink
  const client = fs.client
  const stream =
    slot.kind === SlotKind.TTY || slot.kind === SlotKind.VFS
      ? undefined
      : boundStream(sink, slot, table.inForkChild ? undefined : table.peek(STDERR))
  const check = () => {
    const live = client.diagnosticSlot(STDERR)
    if (!live) return -EAGAIN
    if (live === SLOT_CLOSED || !sameSlot(slot, live)) return -EBADF
    return 0
  }
  return (data: Uint8Array) => {
    const stale = check()
    if (stale) return stale
    const result = client.withGrantRights(writeGrant, () => {
      client.fcntlFdSync(
        STDERR,
        FcntlFdCmd.DIAGNOSTIC_GETFD,
        BigIntConstructor(fs.connection.contextKey),
        slot.slotIncarnation,
      )
      deadline.check()
      if (slot.kind === SlotKind.TTY) return check()
      if (stream) return stream(data)
      const part = typedArraySubarray(data, 0, MAX_FRAMED_WRITE_BYTES)
      return client.writeDiagnostic(STDERR, part)
    })
    if (slot.kind !== SlotKind.TTY || result) return result
    return sink.terminal?.(slot, data) ?? -ENOTSUP
  }
}

/** Only a transient seqlock read retries. An active borrowed image has no parent authority.
 * A committed landing already has its kernel table back but still caches child descriptors. */
function bindStderr(sink: DiagnosticSink) {
  const { table, deadline } = sink
  const borrowed = table.inForkChild
  if (borrowed && (!sink.pendingLanding || !table.kernelAttached)) return () => -EBADF
  if (!table.kernelAttached) return localWriter(sink, table.peek(STDERR))
  deadline.check()
  const slot = sink.fs.client.diagnosticSlot(STDERR)
  if (slot === SLOT_CLOSED) return () => -EBADF
  if (!slot?.slotIncarnation) return undefined
  return kernelWriter(sink, slot)
}

export async function writeRuntimeDiagnostic(error: unknown, sink: DiagnosticSink): Promise<void> {
  const { deadline } = sink
  let writer = bindStderr(sink)
  while (!writer) {
    await new PromiseConstructor<void>((resolve) => scheduleTimeout(resolve, 1))
    writer = bindStderr(sink)
  }
  const bytes = encodeUtf8Text(`${describeWorkerError(error)}\n`)
  await drainWithin(bytes, writer, deadline)
}

export interface WorkerFailureDelivery {
  readonly fs: VfsRuntimeClient
  readonly wasi: Wasi | null
  readonly revoked: () => boolean
  readonly diagnosticClock?: () => number
  readonly createTerminal?: (
    deadline: DiagnosticDeadline,
  ) => (slot: SharedSlotSnapshot, data: Uint8Array) => number
  readonly offerOutput?: TerminalOutputWriter["tryWrite"]
  readonly postToHost: (message: RuntimeWorkerMessage) => void
  readonly defaultTarget?: (entry: Descriptor) => 1 | 2 | undefined
  readonly pendingLanding: boolean
  readonly onDeadline: (deadline: DiagnosticDeadline) => void
}

export async function deliverWorkerFailure(
  error: unknown,
  report: ReturnType<typeof cleanupReport>,
  ctx: WorkerFailureDelivery,
): Promise<void> {
  try {
    const deadline = new DiagnosticDeadline(
      () => !ctx.wasi?.descriptors.kernelAttached || !ctx.revoked(),
      ctx.diagnosticClock,
    )
    ctx.onDeadline(deadline)
    ctx.fs.client.finishWithin(deadline)
    const terminal = ctx.createTerminal?.(deadline)
    if (ctx.wasi)
      await writeRuntimeDiagnostic(error, {
        fs: ctx.fs,
        table: ctx.wasi.descriptors,
        deadline,
        terminal,
        output: diagnosticOutput(ctx.offerOutput, ctx.postToHost),
        defaultTarget: ctx.defaultTarget,
        pendingLanding: ctx.pendingLanding,
      })
  } catch (failure) {
    report.diagnostic(failure)
  }
}
