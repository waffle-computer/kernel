/**
 * What programs ask of the graphics card. It loads later, so what it needs of the kernel comes with the `Caller`: an import would
 * make a bundle of one file wrap modules that every call uses. They write commands into a ring of their connection and read replies from another one,
 * and the display's Worker is at the other end. The page only hears of a connection when it begins and ends.
 */
import { GPU_ERRNO, GPU_TERMINAL, ReaderLock } from "../../browser/display/protocol.ts"
import { GpuResourceError, type Handle } from "../../browser/gpu/protocol.ts"
import { LogicalAppend } from "../../browser/gpu/transport.ts"
import { EBUSY, EINVAL, EPIPE } from "../../core/control/errno.ts"
import type { BLOCK } from "../abi/calls.ts"
import type { NO_DEADLINE, Seat } from "../abi/placement.ts"
import type { RustCore } from "../core/core.ts"
import type { Guest } from "../abi/wire.ts"
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.ts"
import type { WorkerKernel as Kernel } from "../worker/task/binding.ts"
import type { Task } from "../worker/task/task.ts"
import { Connection } from "./connection.ts"
import type { Asked, Questions } from "./questions.ts"

const WORD_BYTES = 4
const HANDLE_BYTES = 8
const NS_PER_MS = 1e6

/** The thread that calls. */
type Asker = Pick<Task, "slot" | "pid" | "deadline">
/** What a call that waits has done so far. */
interface Noted {
  /** What an `open` asks the page. After that it waits for the display's Worker. */
  readonly opening?: Asked
  /** What it has not written yet. */
  readonly writing?: LogicalAppend
  /**
   * It waits for replies. Nobody else may read those of `turn` meanwhile. After a handler it has none until it can go on, and doesn't
   * keep the connection either, because the handler may have closed that.
   */
  readonly reading?: { readonly turn?: Connection }
}
/** By the thread that calls. One that finds nothing here begins its call. Handlers only run in the middle of `completions`. */
export type AllNoted = WeakMap<Asker, Noted>

/** The import's memory, and who calls it. */
export interface Caller {
  readonly seat: Pick<Seat<Asker>, "proc" | "deadline">
  readonly guest: Guest
  readonly calls: {
    readonly kernel: Kernel
    readonly core: Pick<RustCore, "toldHere">
    tick(proc: Asker): number
  }
  readonly page: Questions
  readonly noted: AllNoted
  readonly BLOCK: typeof BLOCK
  readonly NO_DEADLINE: typeof NO_DEADLINE
}

export function open(caller: Caller, flags: number, out: number): number {
  const { guest, page, noted } = caller
  const { proc } = caller.seat
  const { kernel } = caller.calls
  // Before anything is looked at, so that no wake-up is missed.
  const asleep = kernel.blockUntil(proc.slot)
  let opening = noted.get(proc)?.opening
  if (!opening) {
    if (!guest.holds(out, WORD_BYTES) || flags !== 0) return -EINVAL
    opening = page.open(kernel, proc)
    noted.set(proc, { opening })
  }
  const { answer, waiting } = opening
  if (answer === undefined) {
    waiting.add(proc.slot)
    return asleep
  }
  if (typeof answer === "number") {
    noted.delete(proc)
    return answer
  }
  const connection = find(caller, answer.id)
  if (typeof connection === "number") {
    // Another thread has guessed its number and closed it already.
    if (connection !== caller.BLOCK) noted.delete(proc)
    return connection
  }
  const { status } = connection
  if (connection.isPending) {
    connection.opening.add(proc.slot, status)
    return asleep
  }
  noted.delete(proc)
  if (status < 0) {
    page.close(kernel, proc, connection.id)
    return status
  }
  guest.view.setUint32(out, connection.id, true)
  return 0
}

/** The connection, `BLOCK` while the page says whether another thread has opened it, or a negative errno. */
function find(caller: Caller, id: number): Connection | number {
  const { proc } = caller.seat
  const { kernel } = caller.calls
  const asleep = kernel.blockUntil(proc.slot)
  const image = caller.page.imageOf(kernel, proc)
  const connections = caller.page.connectionsOf(image)
  let found = connections.get(id)
  if (found instanceof Connection) return found
  if (!found) {
    found = caller.page.find(kernel, image, id)
    connections.set(id, found)
  }
  const { answer, waiting } = found
  if (answer === undefined) {
    waiting.add(proc.slot)
    return asleep
  }
  // The next call may ask about one that has been opened meanwhile.
  if (typeof answer === "number") {
    caller.page.forget({ ...image, id })
    return answer
  }
  const connection = new Connection(kernel, answer)
  connections.set(id, connection)
  return connection
}

export function append(caller: Caller, id: number, ptr: number, length: number): number {
  const { seat, guest, noted } = caller
  const { proc } = seat
  if (!guest.holds(ptr, length)) return -EINVAL
  const connection = find(caller, id)
  if (typeof connection === "number") return connection
  const bytes = guest.bytes.subarray(ptr, ptr + length)
  let writing = noted.get(proc)?.writing
  try {
    if (writing) writing.goOnWith(bytes)
    else if (connection.failure !== 0) return connection.failure
    else writing = new LogicalAppend(connection.commands, bytes)
    const result = write(caller, connection, writing)
    if (result === caller.BLOCK) noted.set(proc, { writing })
    else noted.delete(proc)
    return result
  } catch (error) {
    rethrowStackExhaustion(error)
    // The connection has ended when the program has changed its commands while they were copied.
    noted.delete(proc)
    return error instanceof GpuResourceError ? GPU_ERRNO.resource : -EINVAL
  }
}
function write(
  { seat: { proc }, calls }: Caller,
  connection: Connection,
  writing: LogicalAppend,
): number {
  for (;;) {
    const asleep = calls.kernel.blockUntil(proc.slot)
    const seen = connection.commands.sequence()
    const result = writing.advance()
    if (result === "done") return 0
    if (result === "terminal") return connection.failure
    if (result !== "progress") {
      connection.writers.add(proc.slot, seen)
      return asleep
    }
    const turn = calls.tick(proc)
    if (turn !== 0) return turn
  }
}

/** A length of time begins at what programs are told, as in `bridge/src/waits.rs`. One of 0 is over at once. */
function endAfter(ns: number, core: Caller["calls"]["core"]): number {
  if (ns < 0) return Infinity
  return ns === 0 ? performance.now() : core.toldHere() + ns / NS_PER_MS
}
export function completions(
  caller: Caller,
  id: number,
  ptr: number,
  length: number,
  ns: number,
  out: number,
): number {
  const { seat, guest, calls, noted, BLOCK, NO_DEADLINE } = caller
  const { proc } = seat
  if (!guest.holds(ptr, length) || !guest.holds(out, WORD_BYTES)) return -EINVAL
  const reading = noted.get(proc)?.reading
  const connection = reading?.turn ?? find(caller, id)
  if (connection === BLOCK) return BLOCK
  if (typeof connection === "number") return readEnds(caller, connection)
  if (seat.deadline === NO_DEADLINE) seat.deadline = endAfter(ns, calls.core)
  const asleep = calls.kernel.blockUntil(proc.slot)
  const seen = connection.replies.sequence()
  const isTurn = reading?.turn !== undefined || connection.tryRead()
  if (!isTurn && !reading) return readEnds(caller, -EBUSY)
  const result = isTurn ? connection.drain(guest.bytes.subarray(ptr, ptr + length)) : 0
  if (result === 0 && performance.now() < seat.deadline) {
    // While its handlers ran, another thread has begun to read. That one is first then.
    if (isTurn) connection.readers.add(proc.slot, seen)
    else connection.turns.add(proc.slot, ReaderLock.held)
    noted.set(proc, { reading: isTurn ? { turn: connection } : {} })
    proc.deadline = seat.deadline
    return asleep
  }
  if (isTurn) connection.endRead()
  if (result >= 0) guest.view.setUint32(out, result, true)
  return readEnds(caller, Math.min(result, 0))
}
function readEnds({ seat, noted, NO_DEADLINE }: Caller, result: number): number {
  noted.delete(seat.proc)
  seat.deadline = NO_DEADLINE
  return result
}

export function payload(
  caller: Caller,
  id: number,
  at: number,
  ptr: number,
  length: number,
): number {
  const { guest } = caller
  if (!guest.holds(ptr, length)) return -EINVAL
  const words = guest.take(at, HANDLE_BYTES)
  if (!words) return -EINVAL
  const connection = find(caller, id)
  if (typeof connection === "number") return connection
  const handle: Handle = {
    id: words.getUint32(0, true),
    generation: words.getUint32(WORD_BYTES, true),
  }
  return connection.failure || connection.copy(handle, guest.bytes.subarray(ptr, ptr + length))
}

export function close(caller: Caller, id: number): number {
  const connection = find(caller, id)
  // One that was closed before is no error.
  if (typeof connection === "number") return connection === -EPIPE ? 0 : connection
  connection.end(GPU_TERMINAL.closed)
  caller.page.close(caller.calls.kernel, caller.seat.proc, id)
  return 0
}
