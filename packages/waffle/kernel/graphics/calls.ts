/**
 * What programs ask of the graphics card. It loads later, so what it needs of the kernel comes with the `Caller`: an import would
 * make a bundle of one file wrap modules that every call uses. They write commands into a ring of their connection and read replies from another one,
 * and the display's Worker is at the other end. The page only hears of a connection when it begins and ends.
 */
import { GPU_ERRNO, GPU_TERMINAL } from "../../browser/display/protocol.ts"
import { GpuResourceError, type Handle } from "../../browser/gpu/protocol.ts"
import { LogicalAppend } from "../../browser/gpu/transport.ts"
import { EBUSY, EINVAL, EPIPE } from "../../core/control/errno.ts"
import type { BLOCK } from "../abi/calls.ts"
import type { NO_DEADLINE, Seat } from "../abi/placement.ts"
import type { Guest } from "../abi/wire.ts"
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.ts"
import type { Kernel, Task } from "../core.ts"
import { Connection } from "./connection.ts"
import type { Asked, page } from "./questions.ts"

const WORD_BYTES = 4
const HANDLE_BYTES = 8
const NS_PER_MS = 1e6

/** The thread that calls. */
type Asker = Pick<Task, "slot" | "pid" | "deadline">
/** An `open` that waits: first for the page, then for the display's Worker. */
interface Opening {
  readonly asked: Asked
  connection?: Connection
}
const openings = new WeakMap<Asker, Opening>()
/** What a thread has not written yet. */
const appends = new WeakMap<Asker, LogicalAppend>()
/** Whose replies a thread is waiting for. */
const reading = new WeakMap<Asker, Connection>()

/** The connections of one process, by their numbers, and those that this Worker has asked about. */
type Connections = Map<number, Connection | Asked>
function connectionsOf({ page: { known } }: Caller, pid: number): Connections {
  const all = known as Map<number, Connections>
  const found = all.get(pid)
  if (found) return found
  const made: Connections = new Map()
  all.set(pid, made)
  return made
}

/** The import's memory, and who calls it. */
export interface Caller {
  readonly seat: Pick<Seat<Asker>, "proc" | "deadline">
  readonly guest: Guest
  readonly calls: { readonly kernel: Kernel; tick(proc: Asker): number }
  readonly page: typeof page
  readonly BLOCK: typeof BLOCK
  readonly NO_DEADLINE: typeof NO_DEADLINE
}

export function open(caller: Caller, flags: number, out: number): number {
  const { guest, page } = caller
  const { proc } = caller.seat
  const { kernel } = caller.calls
  // Before anything is looked at, so that no wake-up is missed.
  const asleep = kernel.blockUntil(proc.slot)
  let opening = openings.get(proc)
  if (!opening) {
    if (!guest.holds(out, WORD_BYTES) || flags !== 0) return -EINVAL
    opening = { asked: page.open(kernel, proc) }
    openings.set(proc, opening)
  }
  const { answer, waiting } = opening.asked
  if (answer === undefined) {
    waiting.add(proc.slot)
    return asleep
  }
  if (typeof answer === "number") {
    openings.delete(proc)
    return answer
  }
  const connection = (opening.connection ??= new Connection(kernel, answer))
  const { status } = connection
  if (connection.isPending) {
    connection.opening.add(proc.slot, status)
    return asleep
  }
  openings.delete(proc)
  if (status < 0) return status
  connectionsOf(caller, proc.pid).set(connection.id, connection)
  guest.view.setUint32(out, connection.id, true)
  return 0
}

/** The connection, `BLOCK` while the page says whether another thread has opened it, or a negative errno. */
function find(caller: Caller, id: number): Connection | number {
  const { proc } = caller.seat
  const { kernel } = caller.calls
  const asleep = kernel.blockUntil(proc.slot)
  const connections = connectionsOf(caller, proc.pid)
  let found = connections.get(id)
  if (found instanceof Connection) return found
  if (!found) {
    found = caller.page.find(kernel, proc.pid, id)
    connections.set(id, found)
  }
  const { answer, waiting } = found
  if (answer === undefined) {
    waiting.add(proc.slot)
    return asleep
  }
  // The next call may ask about one that has been opened meanwhile.
  connections.delete(id)
  if (typeof answer === "number") return answer
  const connection = new Connection(kernel, answer)
  connections.set(id, connection)
  return connection
}

export function append(caller: Caller, id: number, ptr: number, length: number): number {
  const { seat, guest } = caller
  const { proc } = seat
  if (!guest.holds(ptr, length)) return -EINVAL
  const connection = find(caller, id)
  if (typeof connection === "number") return connection
  const bytes = guest.bytes.subarray(ptr, ptr + length)
  let writing = appends.get(proc)
  try {
    if (writing) writing.goOnWith(bytes)
    else if (connection.failure !== 0) return connection.failure
    else writing = new LogicalAppend(connection.commands, bytes)
    const result = write(caller, connection, writing)
    if (result === caller.BLOCK) appends.set(proc, writing)
    else appends.delete(proc)
    return result
  } catch (error) {
    rethrowStackExhaustion(error)
    // It says so when the program changes its commands while they are copied, and gives its place among the writers back.
    writing?.cancel(GPU_TERMINAL.protocol)
    appends.delete(proc)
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

export function completions(
  caller: Caller,
  id: number,
  ptr: number,
  length: number,
  ns: number,
  out: number,
): number {
  const { seat, guest, BLOCK, NO_DEADLINE } = caller
  const { proc } = seat
  if (!guest.holds(ptr, length) || !guest.holds(out, WORD_BYTES)) return -EINVAL
  const connection = reading.get(proc) ?? find(caller, id)
  if (typeof connection === "number") return connection
  if (!reading.has(proc) && !connection.tryRead()) return -EBUSY
  if (seat.deadline === NO_DEADLINE)
    seat.deadline = ns < 0 ? Infinity : performance.now() + ns / NS_PER_MS
  const result = read(caller, connection, guest.bytes.subarray(ptr, ptr + length))
  if (result === BLOCK) {
    reading.set(proc, connection)
    return BLOCK
  }
  reading.delete(proc)
  connection.endRead()
  seat.deadline = NO_DEADLINE
  if (result < 0) return result
  guest.view.setUint32(out, result, true)
  return 0
}
function read(
  { seat, calls: { kernel } }: Caller,
  connection: Connection,
  into: Uint8Array,
): number {
  const { proc, deadline } = seat
  const asleep = kernel.blockUntil(proc.slot)
  const seen = connection.replies.sequence()
  const result = connection.drain(into)
  if (result !== 0 || performance.now() >= deadline) return result
  connection.readers.add(proc.slot, seen)
  proc.deadline = deadline
  return asleep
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
  const { pid } = caller.seat.proc
  const connection = find(caller, id)
  // One that was closed before is no error.
  if (typeof connection === "number") return connection === -EPIPE ? 0 : connection
  connection.end(GPU_TERMINAL.closed)
  connectionsOf(caller, pid).delete(id)
  caller.page.close(pid, id)
  return 0
}
