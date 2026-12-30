/** A listener's transfers on real tables, without a socket: a fork gets what the page has open, and a program opens what the page takes over. */
import { afterEach } from "bun:test"
import { Directories } from "../../../../../../kernel/page/own/directories.ts"
import { KernelError } from "../../../../../../kernel/page/own/kernel-error.ts"
import { Notices } from "../../../../../../kernel/page/own/notices.ts"
import {
  type ReadableFile,
  Transfers,
} from "../../../../../../kernel/page/own/network/transfers/transfers.ts"
import { Outside } from "../../../../../../kernel/sockets/outside.ts"
import { Errno as VfsErrno, VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { countsOf } from "../../../../audit/counts.ts"
import { Callers } from "../../../../callers.ts"
import { Domain, Errno, P, SocketType, StoreErrno, Task } from "../../../../core.ts"
import { endProcess } from "../../../../processes.ts"
import type { Someone } from "../../../beside.ts"
import { machineOf } from "../../../api/life/machine.ts"

export const FOLDER = "/tmp"
export const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)
export const patternOf = (size: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, at) => (at * 31 + (at >> 8)) & 0xff)

const ends: (() => unknown)[] = []
afterEach(async () => {
  for (const end of ends.splice(0).toReversed()) await end()
})
export const atEnd = (end: () => unknown): void => void ends.push(end)

/** The numbers of WASI, and those of Linux, that these errors carry. */
const nameIn = (numbers: object, errno: number): string | undefined =>
  Object.entries(numbers).find(([, number]) => number === errno)?.[0]
function nameOf(error: unknown): string {
  if (error instanceof VfsErrnoError) return nameIn(VfsErrno, error.errno) ?? String(error)
  if (!(error instanceof KernelError)) return String(error)
  const name = nameIn({ ...StoreErrno, ...Errno }, error.errno)
  return name ? `E${name}` : String(error)
}
/** The name of the error that a call ends with, or `ok`. */
export async function codeOf(work: () => unknown): Promise<string> {
  try {
    await work()
    return "ok"
  } catch (error) {
    return nameOf(error)
  }
}

export interface Peer {
  readonly program: Someone
  end(): void
}

export async function world() {
  const { kernel, files, core, beside } = machineOf()
  if (!core) throw new Error("only the core in Rust passes files")
  const outside = await Outside.start(kernel, { core })
  atEnd(() => outside.stop())
  const notices = new Notices(kernel.words)
  atEnd(() => notices.stop())
  const directories = new Directories(files)
  const { slot } = outside
  const listener = (): Transfers => {
    const all = { core, kernel, files, notices, slot, directories: async () => directories }
    const transfers = new Transfers(all)
    atEnd(() => transfers.end())
    return transfers
  }
  const directory = await directories.hold(FOLDER)
  const place = (name: string, uid = 0, gid = 0) => ({ directory, name, uid, gid })
  const own = new Task(slot, kernel.proc(slot, P.Pid))
  const { root, system } = beside
  const byAll = new Callers(beside.world)
  /** Another process that has all that is open there now, as after a message. */
  const peer = (): Peer => {
    const child = beside.fork(own)
    let isOver = false
    const end = (): void => {
      if (!isOver) endProcess(beside.world.kernel, child.slot, 0)
      isOver = true
    }
    atEnd(end)
    return { program: beside.programIn(child.slot), end }
  }
  /** What is in use, but for the processes, whose rows stay until somebody collects them. */
  const counts = () => {
    const { files, pipes, blocks } = countsOf(kernel)
    return { files, pipes, blocks }
  }
  return {
    beside,
    counts,
    directories,
    directory,
    files,
    kernel,
    listener,
    notices,
    outside,
    /** Opens what a message would have brought. */
    arrived: beside.programIn(slot),
    peer,
    pipe: () => byAll.pipe(own),
    socket: (): number => {
      const kind = { domain: Domain.UNIX, type: SocketType.STREAM }
      return core.socketsOf(slot, outside.sockets).open(kind, false)
    },
    place,
    root,
    slot,
    system,
  }
}
export type TransferScene = Awaited<ReturnType<typeof world>>

/** The number that an ID stands for. Nobody has it pinned after this. */
export function numberOf(transfers: Transfers, id: string): number {
  const pinned = transfers.pin(id)
  pinned.unpin()
  return pinned.descriptor
}
/** As the listener does it for a reader of pixels. */
export async function keptOf(transfers: Transfers, id: string): Promise<ReadableFile> {
  const pinned = transfers.pin(id)
  try {
    return await pinned.duplicate(new AbortController().signal)
  } finally {
    pinned.unpin()
  }
}
