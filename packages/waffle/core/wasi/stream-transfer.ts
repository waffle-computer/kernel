import { totalLength, writeAll } from "./chunks.js"
import { EAGAIN, ENOTSUP, EPIPE } from "../control/errno.js"
import type { Descriptor, DescriptorTable } from "../descriptors.js"
import type { Stream } from "./stream.js"
import { FDFLAG_NONBLOCK } from "../fd-flags.js"
import type { FileSystem } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../rights.js"
import { liveStreamFlags } from "./fdstat.js"
import { mayBeReplaced, orReplaced, slotHold } from "./stream-hold.js"

interface StreamCaller {
  readonly fs: FileSystem
  /** Whether the program can start threads. */
  readonly threaded?: boolean | undefined
  /** Parks while the process is stopped. */
  readonly parkIfJobStopped?: (() => void) | undefined
  readonly raiseSigpipe?: (() => void) | undefined
}

/** A participating read can take one terminal turn under the same descriptor and restart loop. */
export type TerminalRead = (
  stream: Stream,
  chunks: readonly Uint8Array[],
  nonblocking: boolean,
) => number | undefined

/** Read into `chunks` from `entry`'s pipe, terminal or device, as one call. */
export function readStream(
  caller: StreamCaller,
  table: DescriptorTable,
  entry: Descriptor,
  resource: Stream,
  chunks: readonly Uint8Array[],
  terminalRead?: TerminalRead,
): number {
  const blocking = !(liveStreamFlags(resource, caller.fs) & FDFLAG_NONBLOCK)
  const replaceable = mayBeReplaced(caller, table, resource)
  if (terminalRead && resource.kind === NodeKinds.TERMINAL && !replaceable) {
    const result = terminalRead(resource, chunks, !blocking)
    if (result !== undefined) return blocking ? orReplaced(entry, result) : result
  }
  if (blocking && !replaceable) return orReplaced(entry, resource.read(chunks))
  if (blocking) caller.parkIfJobStopped?.()
  const ready = (blocking ? readNow(resource, chunks) : resource.tryRead?.(chunks)) ?? -ENOTSUP
  if (!replaceable) return ready
  if (!blocking || ready !== -EAGAIN) return orReplaced(entry, ready)
  return orReplaced(entry, resource.read(chunks, slotHold(caller.fs, table, entry, RIGHT_FD_READ)))
}

/** What a blocking read returns without waiting, or `-EAGAIN`. */
function readNow(resource: Stream, chunks: readonly Uint8Array[]): number | undefined {
  return resource.readReady ? resource.readReady(chunks) : resource.tryRead?.(chunks)
}

/**
 * Write `chunks` to `entry`'s pipe, terminal or device, as one call.
 *
 * A blocking write ends when every byte is in. It returns a smaller count only when a signal, an
 * error or the last reader's close ended it after some bytes moved.
 */
export function writeStream(
  caller: StreamCaller,
  table: DescriptorTable,
  entry: Descriptor,
  resource: Stream,
  chunks: readonly Uint8Array[],
): number {
  const blocking = !(liveStreamFlags(resource, caller.fs) & FDFLAG_NONBLOCK)
  if (!mayBeReplaced(caller, table, resource)) {
    if (blocking) return orReplaced(entry, writeInParts(caller, resource, chunks))
    return finishStreamWrite(caller, resource, chunks, resource.tryWrite?.(chunks) ?? -ENOTSUP)
  }
  if (blocking) return orReplaced(entry, writeHeld(caller, table, entry, resource, chunks))
  const result = resource.tryWrite?.(chunks) ?? -ENOTSUP
  return orReplaced(entry, finishStreamWrite(caller, resource, chunks, result))
}

/**
 * Write to a stream that another thread can replace meanwhile. A write that goes in parts has the
 * kernel hold the descriptor before the first one: after some bytes moved, the call can't start
 * again on the descriptor that took its place.
 */
function writeHeld(
  caller: StreamCaller,
  table: DescriptorTable,
  entry: Descriptor,
  resource: Stream,
  chunks: readonly Uint8Array[],
): number {
  caller.parkIfJobStopped?.()
  const whole = resource.writeWhole?.(chunks)
  if (whole !== undefined && whole !== -EAGAIN)
    return finishStreamWrite(caller, resource, chunks, whole)
  const hold = slotHold(caller.fs, table, entry, RIGHT_FD_WRITE)
  if (whole === undefined) return hold(() => writeInParts(caller, resource, chunks))
  return finishStreamWrite(caller, resource, chunks, resource.write(chunks, hold))
}

function writeInParts(
  caller: StreamCaller,
  resource: Stream,
  chunks: readonly Uint8Array[],
): number {
  return writeAll(chunks, (rest) => finishStreamWrite(caller, resource, rest, resource.write(rest)))
}

/** Raise `SIGPIPE` when `result` says that nobody reads the stream, and return `result`. */
export function finishStreamWrite(
  { raiseSigpipe }: Pick<StreamCaller, "raiseSigpipe">,
  resource: Stream,
  chunks: readonly Uint8Array[],
  result: number,
): number {
  if (result !== -EPIPE || resource.suppressSigpipe) return result
  // Linux's write on a socket reaches sendmsg, which signals even for no bytes, where
  // pipe_write returns 0 for none before it looks for a reader.
  const signals =
    resource.kind === NodeKinds.SOCKET ||
    (resource.kind === NodeKinds.PIPE && totalLength(chunks) > 0)
  if (signals) raiseSigpipe?.()
  return result
}
