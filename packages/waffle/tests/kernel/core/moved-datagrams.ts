/**
 * Another thread changes the descriptor at every step of a write to a datagram socket. A longer write looks at its descriptor again
 * once it knows that this is no stream. Whatever it finds, the datagram arrives as a whole at one place, or the call says `EBADF`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { Open, Whence } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Errno, F, FileKind, NONE, P } from "../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import type { atEachStep } from "./between.ts"
import { BUFFER, emptyMemory, Program } from "./program.ts"
import { netWith } from "./programs.ts"
import { inet, RESULT } from "./socket-steps.ts"
import { secondThread } from "./talker.ts"

/** The longest write that is over in one step, and the shortest that may take more. */
const LENGTHS = [4096, 4097] as const
const [PORT, OTHER_PORT] = [5001, 5002] as const
const FILE = "/open/other"
/** More than two datagrams have. */
const ROOM = 10_000
const PAGES = 8
const OWNER = 0
/** So many steps have different bytes at each place. It is prime, so it fits to no size in the kernel. */
const PATTERNS = 251

enum Change {
  Socket = "puts another datagram socket there",
  File = "puts a file there",
  Nothing = "closes it",
}

function datagramSocket(program: Program, name: "bind" | "connect", port: number): number {
  const errno = program.net("socket", Domain.INET4, SocketType.DGRAM, 0, RESULT)
  if (errno !== 0) throw new Error(`socket: errno ${errno}`)
  const fd = program.view.getUint32(RESULT, true)
  if (netWith(program.h, name, fd, inet(port)) !== 0) throw new Error(`${name} to ${port}`)
  return fd
}
/** Where a datagram passes in the kernel, and where it arrives, there is nothing of the one before, or of what was just sent. */
function datagramsAt(program: Program, fd: number): readonly Uint8Array[] {
  const { stage } = program.h.world.kernel.core as RustCore
  const came: Uint8Array[] = []
  for (;;) {
    stage.fill(0)
    program.fill(0, ROOM)
    const errno = program.net("recv", fd, BUFFER, ROOM, Message.DONTWAIT, RESULT)
    if (errno === Errno.AGAIN) return came
    if (errno !== 0) throw new Error(`recv: errno ${errno}`)
    came.push(program.bytes.slice(BUFFER, BUFFER + program.view.getUint32(RESULT, true)))
  }
}
function writeWhileChanged(
  eachStep: typeof atEachStep,
  length: number,
  change: Change,
  bad: string[],
): string {
  const name = `write a datagram of ${length} bytes while another thread ${change}`
  const h = new Hand(false)
  const setup = new Program(h, PAGES)
  const receivers = [PORT, OTHER_PORT].map((port) => datagramSocket(setup, "bind", port))
  const own = datagramSocket(setup, "connect", PORT)
  const others = {
    [Change.Socket]: datagramSocket(setup, "connect", OTHER_PORT),
    [Change.File]: h.open(FILE, { flags: Open.CREAT, write: true }),
    [Change.Nothing]: undefined,
  }
  const [other, file] = [others[change], others[Change.File]]
  const helper = secondThread(h)
  const { by, kernel } = h.world
  let gone: number = NONE
  const act = ({ world }: Hand): void => {
    gone = kernel.file(helper.home, own)
    const now =
      other === undefined
        ? world.processes.close(helper.home, own)
        : world.by.dup(helper, other, own, true, false) - own
    if (now !== 0) throw new Error(`${name}: ${now}`)
  }
  const inFile = (): readonly Uint8Array[] => {
    const into = new Uint8Array(ROOM)
    by.seek(h.task, file, 0, Whence.SET)
    const count = by.read(h.task, file, into)
    if (count < 0) throw new Error(`${name}: the file answers ${count}`)
    return count === 0 ? [] : [into.subarray(0, count)]
  }
  return eachStep(name, h, OWNER, act, (step) => {
    const where = `${name}, at step ${step}`
    const program = new Program(h, PAGES, emptyMemory(PAGES))
    // What the kernel still has of the step before is nowhere the same.
    const sent = Uint8Array.from({ length }, (_, at) => (step + at) % PATTERNS)
    const isSent = (bytes: Uint8Array): boolean =>
      bytes.length === length && bytes.every((byte, at) => byte === sent[at])
    program.bytes.set(sent, BUFFER)
    program.list([BUFFER, length])
    gone = NONE
    const errno = program.write(own)
    const isChanged = gone !== NONE
    if (isChanged && kernel.fileWord(gone, F.Kind) !== FileKind.Free)
      bad.push(`${where}: the first one stays open`)
    if (kernel.proc(h.task.slot, P.Uses) !== 0) bad.push(`${where}: it keeps a file`)
    const isRefused = isChanged && change === Change.Nothing && errno === Errno.BADF
    if (!isRefused && (errno !== 0 || program.moved !== length))
      bad.push(`${where}: errno ${errno}, ${program.moved} bytes`)
    const came = receivers.flatMap((fd) => datagramsAt(program, fd)).concat(inFile())
    const lengths = came.map((bytes) => bytes.length).join(" and ") || "no"
    const others = came.every(isSent) ? "" : ", not as they were sent"
    if (came.length !== (isRefused ? 0 : 1) || others)
      bad.push(`${where}: errno ${errno}, and ${lengths} bytes arrive${others}`)
  })
}
/** `eachStep` is that of `between.ts`, which has these among its own. */
export const movedDatagrams = (eachStep: typeof atEachStep, bad: string[]): string[] =>
  Object.values(Change).flatMap((change) =>
    LENGTHS.map((length) => writeWhileChanged(eachStep, length, change, bad)),
  )
