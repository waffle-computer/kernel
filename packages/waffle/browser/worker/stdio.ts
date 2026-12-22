import type { Descriptor, DescriptorTable } from "../../core/descriptors.js"
import { OutputStream } from "./message-types.js"
import type { RuntimeWorkerMessage } from "./contracts.js"
import type { Stream, Wasi } from "../../core/index.js"
import {
  typedArrayLength,
  SetConstructor,
  arrayAppend,
  objectFreeze,
  setAdd,
  setHas,
} from "../../proc/intrinsics.ts"
import { isSyntheticRootRow } from "../../proc/directory.js"
import type { WorkerProcessTransport } from "../../proc/worker-client.js"
import { guardedStream } from "../guarded-stream.js"
import {
  attachTerminalOutput,
  type TerminalOutputConnection,
  hostTerminalStream,
  type TerminalOutputWriter,
  type TerminalOutputWriterOptions,
} from "../terminal-output.js"
import type { RuntimeWorkerState, WorkerExecutor } from "../worker.js"

export function ownedStreams(stdio: WorkerExecutor["stdio"]): Stream[] {
  const streams = [stdio?.[0], stdio?.[1], stdio?.[2]]
  const owned: Stream[] = []
  for (let index = 0; index < streams.length; index++) {
    const stream = streams[index]
    if (stream) arrayAppend(owned, stream)
  }
  return owned
}

export function hostOutputWriter(
  connection: TerminalOutputConnection | undefined,
  options: TerminalOutputWriterOptions,
  bindDiagnostic?: (offer: TerminalOutputWriter["tryWrite"]) => void,
): TerminalOutputWriter | undefined {
  return connection ? attachTerminalOutput(connection, options, bindDiagnostic) : undefined
}

export function initialStdio(
  runtimeState: RuntimeWorkerState | null,
  ownedStdio: Partial<Record<0 | 1 | 2, Stream>> | undefined,
  checkActive: () => void,
  hostOutput: TerminalOutputWriter | undefined,
  transport?: WorkerProcessTransport,
  /** A secondary thread image: its process's descriptors are already in the kernel table. */
  threadImage = false,
): {
  stdio: Partial<Record<0 | 1 | 2, Stream | null>> | undefined
  discarded: Stream[]
} {
  if (
    threadImage ||
    transport?.exactDescriptors === true ||
    (runtimeState &&
      (transport
        ? !isSyntheticRootRow(transport.directory, runtimeState)
        : runtimeState.parentPid !== 0))
  )
    return {
      stdio: { 0: null, 1: null, 2: null },
      discarded: ownedStreams(ownedStdio),
    }
  // The root's stdio are its page destinations. Stdin has no input, so a read is end of file, as
  // a child's inherited stdin is; naming it lets every lane of the process reach the same one.
  if (!ownedStdio && hostOutput)
    return {
      stdio: {
        0: hostTerminalStream(0, hostOutput, checkActive),
        1: hostTerminalStream(1, hostOutput, checkActive),
        2: hostTerminalStream(2, hostOutput, checkActive),
      },
      discarded: [],
    }
  if (!ownedStdio) return { stdio: undefined, discarded: [] }
  return {
    stdio: {
      ...(ownedStdio[0] ? { 0: guardedStream(ownedStdio[0], checkActive) } : {}),
      ...(ownedStdio[1] ? { 1: guardedStream(ownedStdio[1], checkActive) } : {}),
      ...(ownedStdio[2] ? { 2: guardedStream(ownedStdio[2], checkActive) } : {}),
    },
    discarded: [],
  }
}

/**
 * The preopens an image places. A secondary thread image places none: its process's preopens are
 * already in the kernel table, and placing another would bind a new descriptor per thread.
 */
export function initialPreopens(
  transport: WorkerProcessTransport | undefined,
  threadImage = false,
): Record<string, string> {
  return threadImage || transport?.exactDescriptors === true ? {} : { "/": "/" }
}

function tableOwnedStdio(
  descriptors: Wasi["descriptors"],
  discarded: readonly Stream[],
): Set<Stream> {
  const tableOwned = new SetConstructor<Stream>()
  for (let index = 0; index < discarded.length; index++) {
    const stream = discarded[index]!
    if (descriptors.hasResource(stream)) setAdd(tableOwned, stream)
  }
  return tableOwned
}

export function closeDiscardedStdio(
  discarded: readonly Stream[],
  tableOwned: ReadonlySet<Stream>,
): void {
  const closed = new SetConstructor<Stream>()
  const errors: unknown[] = []
  for (let index = 0; index < discarded.length; index++) {
    const stream = discarded[index]!
    if (setHas(tableOwned, stream) || setHas(closed, stream)) continue
    setAdd(closed, stream)
    try {
      stream.close?.()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "stdio release failed")
}

/** Why a Worker tears down its POSIX descriptor state: the process exits, a thread member
 * leaves, or the image forgets the descriptors its process still owns. */
export const PosixTeardownKind = objectFreeze({
  SLEEP_DETACH: "sleep-detach",
  PROCESS_EXIT: "process-exit",
  THREAD_MEMBER: "thread-member",
  /**
   * An image of a threaded process: its sibling threads share the descriptors and locks until they
   * stop, and the kernel releases both when the process exits, so the image only forgets them.
   */
  THREADED_PROCESS: "threaded-process",
} as const)

export type PosixTeardownMode =
  | { readonly kind: typeof PosixTeardownKind.SLEEP_DETACH }
  | { readonly kind: typeof PosixTeardownKind.PROCESS_EXIT }
  | { readonly kind: typeof PosixTeardownKind.THREAD_MEMBER }
  | { readonly kind: typeof PosixTeardownKind.THREADED_PROCESS }

export function disposeProcessDescriptors(
  wasi: Wasi,
  discarded: readonly Stream[],
  posixMode: PosixTeardownMode = { kind: PosixTeardownKind.PROCESS_EXIT },
): void {
  const tableOwned = tableOwnedStdio(wasi.descriptors, discarded)
  const errors: unknown[] = []
  const forget =
    posixMode.kind === PosixTeardownKind.THREADED_PROCESS ||
    posixMode.kind === PosixTeardownKind.SLEEP_DETACH
  try {
    if (posixMode.kind === PosixTeardownKind.THREAD_MEMBER) wasi.suppressPosixClose()
    wasi.dropWatches()
    if (posixMode.kind === PosixTeardownKind.PROCESS_EXIT) wasi.releasePosixLocks()
  } catch (error) {
    errors.push(error)
  }
  try {
    if (forget) wasi.descriptors.forget()
    else wasi.descriptors.dispose()
  } catch (error) {
    errors.push(error)
  }
  try {
    closeDiscardedStdio(discarded, tableOwned)
  } catch (error) {
    errors.push(error)
  }
  if (errors.length) throw new AggregateError(errors, "descriptor release failed")
}

/** Host callbacks and named terminals share the image's one immediate transport. */
export type DiagnosticOutput = (target: 1 | 2, data: Uint8Array) => number

export function diagnosticOutput(
  offer: TerminalOutputWriter["tryWrite"] | undefined,
  post: (message: RuntimeWorkerMessage) => void,
): DiagnosticOutput {
  if (offer) return (target, data) => offer(target, [data])
  return (target, data) => {
    const count = typedArrayLength(data)
    post({ type: target === 2 ? OutputStream.STDERR : OutputStream.STDOUT, data })
    return count
  }
}

/** Only the default callback resources created by this Wasi can identify a target this way. */
export function defaultDiagnosticTarget(
  table: DescriptorTable,
  stdio: ReturnType<typeof initialStdio>["stdio"],
) {
  const out = stdio?.[1] === undefined ? table.peek(1)?.resource : undefined
  const err = stdio?.[2] === undefined ? table.peek(2)?.resource : undefined
  if (!out && !err) return undefined
  return (entry: Descriptor): 1 | 2 | undefined => {
    if (entry.resource === err) return 2
    if (entry.resource === out) return 1
    return undefined
  }
}
