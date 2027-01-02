/** A process of a real kernel that has a connection to the graphics card, and the card's end of it. No program runs. */
import { createHost } from "../processes.ts"
import { gpuPayloadLayout } from "../../../browser/display/generated/graphics-layout.ts"
import {
  OPEN_CONTROL_BYTES,
  OpenControl,
  OpenStatus,
  READER_CONTROL_BYTES,
  RECORD_RING_HEADER_BYTES,
} from "../../../browser/display/protocol.ts"
import { RecordRing } from "../../../browser/gpu/ring.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Guest } from "../../../kernel/abi/guest.ts"
import { NO_DEADLINE } from "../../../kernel/abi/placement.ts"
import type { Caller } from "../../../kernel/graphics/calls.ts"
import { Connection } from "../../../kernel/graphics/connection.ts"
import type { Link } from "../../../kernel/graphics/messages.ts"
import { Questions } from "../../../kernel/graphics/questions.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import { P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { makeWorld } from "../world.ts"

export const RING_BYTES = 4096
export const ID = 1
const shared = (bytes: number): SharedArrayBuffer => new SharedArrayBuffer(bytes)

/** Create the process after the test has chosen its core. */
export function connections() {
  const { kernel } = makeWorld()
  const slot = createHost(kernel)
  let pids = 0
  return () => connect(kernel, slot, ++pids)
}

function openLink(): Link {
  const link: Link = {
    id: ID,
    control: shared(OPEN_CONTROL_BYTES),
    commands: shared(RING_BYTES + RECORD_RING_HEADER_BYTES),
    replies: shared(RING_BYTES + RECORD_RING_HEADER_BYTES),
    arena: shared(gpuPayloadLayout.byteLength),
    reader: shared(READER_CONTROL_BYTES),
  }
  new Int32Array(link.control)[OpenControl.status] = OpenStatus.open
  return link
}
const commandsOf = ({ commands }: Link): RecordRing => new RecordRing(commands, 8)

/** Each has a process number of its own, so that no two share a connection. */
function connect(kernel: WorkerKernel, slot: number, pid: number) {
  const link = openLink()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const guest = new Guest()
  guest.bind(memory)
  const connection = new Connection(kernel, link)
  const page = new Questions(() => {})
  const image = page.imageOf(kernel, { slot, pid })
  page.connectionsOf(image).set(ID, connection)
  /** The commands of a new connection of the same process, with the same number. */
  const reopen = (): RecordRing => {
    const next = openLink()
    page.connectionsOf(image).set(ID, new Connection(kernel, next))
    return commandsOf(next)
  }
  const callerOf = (deadline = NO_DEADLINE): Caller => ({
    seat: { proc: { slot, pid, deadline: Infinity }, deadline },
    guest,
    calls: { kernel, core: { toldHere: () => performance.now() }, tick: () => 0 },
    page,
    noted: new WeakMap(),
    BLOCK,
    NO_DEADLINE,
  })
  return {
    link,
    guest,
    connection,
    caller: callerOf(),
    /** Another thread of the same process. */
    thread: () => callerOf(),
    reopen,
    commands: commandsOf(link),
    replies: new RecordRing(link.replies, 16),
    bytes: new Uint8Array(memory.buffer),
    view: new DataView(memory.buffer),
    /** How often the process was woken. */
    wakes: () => Atomics.load(kernel.words, PROC_BASE + slot * P.WORDS + P.Wake),
  }
}
export function publish(ring: RecordRing, record: Uint8Array): void {
  const writer = ring.tryAcquireWriter()
  if (writer.kind !== "acquired") throw new Error(`no writer: ${writer.kind}`)
  writer.writer.tryWrite(record)
  writer.writer.release()
}
