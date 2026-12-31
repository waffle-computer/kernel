/** A listener's transfers on real tables, without a socket: a fork gets what the page has open, and a program opens what the page takes over. */
import { KernelError } from "../../../../../../kernel/tables/kernel-error.ts"
import {
  type ReadableFile,
  Transfers,
} from "../../../../../../kernel/page/own/network/transfers/transfers.ts"
import { FileVisits } from "../../../../../../kernel/shared-memory/files/visit.ts"
import { Outside } from "../../../../../../kernel/sockets/outside.ts"
import { Errno as VfsErrno, VfsErrnoError } from "../../../../../../vfs/errno.ts"
import { countsOf } from "../../../../audit/counts.ts"
import { Callers } from "../../../../callers.ts"
import { Errno as StoreErrno } from "../../../../../../kernel/tables/files.ts"
import { Errno, P } from "../../../../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../../../../kernel/tables/sockets.ts"
import { makeTask } from "../../../../../../kernel/worker/task/task.ts"
import { endProcess } from "../../../../processes.ts"
import { patiently, type Someone } from "../../../beside.ts"
import { sourcePage, type Wanted } from "../../../api/pixels/source-page.ts"

export const FOLDER = "/tmp"
export const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)
export const patternOf = (size: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, at) => (at * 31 + (at >> 8)) & 0xff)

const ends: (() => unknown)[] = []
/** Each test file gives its own hook, and then its worlds end with the test that has made them. */
export const endAfter = (hook: (work: () => Promise<void>) => void): void =>
  hook(async () => {
    for (const end of ends.splice(0).toReversed()) await end()
  })
export const atEnd = (end: () => unknown): void => void ends.push(end)

/** The numbers of WASI, and those of Linux, that these errors carry. */
const nameIn = (numbers: object, errno: number): string | undefined =>
  Object.entries(numbers).find(([, number]) => number === errno)?.[0]
function nameOf(error: unknown): string {
  if (error instanceof VfsErrnoError) return nameIn(VfsErrno, error.errno) ?? String(error)
  if (!(error instanceof KernelError)) return String(error)
  return errnoName(error.errno)
}
/** Of what a program's call has answered, without the sign. */
export function errnoName(errno: number): string {
  const name = nameIn({ ...StoreErrno, ...Errno }, errno)
  return name ? `E${name}` : `errno ${errno}`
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

/** Several turns of the page, in which a call that need not wait would be over. */
export async function isWaiting(work: Promise<unknown>): Promise<boolean> {
  const over = work.then(
    () => false,
    () => false,
  )
  return Promise.race([over, Bun.sleep(20).then(() => true)])
}

export interface Peer {
  readonly program: Someone
  end(): void
}

/** A real page with everything but Workers. `hasDisk` and `tool` are those of `sourcePage`. */
export async function world(wanted: Wanted = {}) {
  const source = await sourcePage(wanted)
  atEnd(() => source.end())
  const { beside, page } = source
  const started = await page.started
  const { bring, core, files, image, kernel, notices } = started
  if (!core) throw new Error("only the core in Rust passes files")
  // What is made there belongs to root too, so that the mode decides for everybody else.
  await patiently(() => beside.root.mkdir(FOLDER, 0o755, { uid: 0, gid: 0 }))
  const outside = await Outside.start(kernel, { core })
  atEnd(() => outside.stop())
  const directories = await page.directories()
  const { slot } = outside
  const listener = (): Transfers => {
    const transfers = new Transfers({
      bring,
      core,
      directories: page.directories,
      files,
      image,
      kernel,
      lost: page.life.ownership.lost,
      notices,
      slot,
      supplies: page.supplies,
      visits: new FileVisits(core, (step) => files.patient(step)),
    })
    atEnd(() => transfers.end())
    return transfers
  }
  const directory = await directories.hold(FOLDER)
  const place = (name: string, uid = 0, gid = 0) => ({ directory, name, uid, gid })
  const own = makeTask(slot, kernel.proc(slot, P.Pid))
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
    /** The process of the page's sockets. */
    own,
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
    source,
    supplies: page.supplies,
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
