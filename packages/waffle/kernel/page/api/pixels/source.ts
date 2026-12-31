/** The files behind `PixelReads`: a path of the page, or what a program has sent. Both end in the same open reference. */
import { Errno, isVfsErrnoError, VfsErrnoError } from "../../../../vfs/errno.ts"
import type { PageInRust } from "../../../core.ts"
import {
  Errno as StoreErrno,
  FileType,
  OpenFlag,
  type Stat as StoreStat,
} from "../../../tables/files.ts"
import { NONE } from "../../../tables/layout.ts"
import type { Descriptor } from "../../../core/files-in-rust.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { FileVisits } from "../../../shared-memory/files/visit.ts"
import { mustHaveVolume } from "../../loss.ts"
import { toStore } from "../../own/files/paths.ts"
import { failure, isErrno, must } from "../../own/files/steps.ts"
import { bringLate } from "../../own/late/elsewhere.ts"
import type { Page, Started } from "../page.ts"
import type { PixelFile } from "./copy.ts"

/** Of a process of the page. Whoever gets it closes it, and nobody else uses its descriptor. */
export interface ReadableFile extends Descriptor {
  close(): Promise<void>
}
const RECEIVED = "a file from a program"

const nothing = (): void => {}
/** The same call without Rust, which nobody makes. */
const nowhereElse = (): number => -StoreErrno.NOSYS
/** Only a file with places in it has pixels. */
function mustBeFile(type: number, name: string): void {
  if (type === FileType.DIR) throw failure(StoreErrno.ISDIR, name)
  if (type !== FileType.FILE) throw failure(StoreErrno.INVAL, name)
}

/** Cancellation keeps its reason. A lost volume and whatever else fails is a broken disk for who reads. */
function errorOf(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason
  if (isVfsErrnoError(error)) return error
  return new VfsErrnoError(Errno.EIO, "The file can't be read", { cause: error })
}

/** The page names a place each time, so the position that the sender shares never moves. */
export class OpenPixels implements PixelFile {
  private closed: Promise<void> | undefined

  constructor(
    private readonly file: ReadableFile,
    private readonly visits: Pick<FileVisits, "visit">,
    private readonly name: string,
  ) {}

  size(signal: AbortSignal): Promise<number> {
    return this.at(0, 0, signal, nothing)
  }
  async visit(
    offset: number,
    length: number,
    signal: AbortSignal,
    copy: (bytes: Uint8Array) => void,
  ): Promise<void> {
    await this.at(offset, length, signal, copy)
  }
  /** Another file can have the descriptor after that. */
  close(): Promise<void> {
    return (this.closed ??= this.file.close())
  }
  private async at(...[offset, length, signal, copy]: Parameters<PixelFile["visit"]>) {
    signal.throwIfAborted()
    if (this.closed) throw failure(StoreErrno.BADF, this.name)
    try {
      const size = await this.visits.visit(this.file, offset, length, signal, copy)
      return must(size, this.name)
    } catch (error) {
      throw errorOf(error, signal)
    }
  }
}

interface Acquired {
  readonly page: Page
  readonly started: Started
  readonly core: PageInRust
  readonly file: ReadableFile
  readonly name: string
  readonly signal: AbortSignal
}
/** What an open file is now. One of `/proc` has no row that the core could tell of, and no places either. */
async function statOf({ started, core, file, name }: Acquired): Promise<StoreStat> {
  let stat: StoreStat | undefined
  const errno = await started.files.patient(() => {
    const facts = core.lookAtOpen(file.slot, file.fd)
    if (typeof facts !== "object") return core.sure(facts)
    ;({ stat } = facts)
    return 0
  })
  if (errno === -StoreErrno.XDEV) throw failure(StoreErrno.INVAL, name)
  must(errno, name)
  if (!stat) throw failure(StoreErrno.NOENT, name)
  return stat
}
/** A visit finds only what is in the store. An installed program or a file that comes later is brought there first. */
async function bringContents(acquired: Acquired): Promise<void> {
  const { page, started, name, signal } = acquired
  const { bring, files, image, steps } = started
  const late = { bring, files, supplies: page.supplies, lost: page.life.ownership.lost }
  for (;;) {
    signal.throwIfAborted()
    const { aux, row, source, type } = await statOf(acquired)
    mustBeFile(type, name)
    if (aux === 0) return
    const program = image.find(source)
    if (program === NONE) await bringLate(late, { row, source }, name, signal)
    else await steps.step(name, () => files.fillContents(row, source, image.bytesOf(program)))
  }
}
async function ready(given: Omit<Acquired, "core">): Promise<PixelFile> {
  const { started, file, name, signal } = given
  const { core, files } = started
  // Without Rust nobody can map a file, and no visit can find its bytes.
  if (!core) throw failure(StoreErrno.NOSYS, name)
  await bringContents({ ...given, core })
  const visits = new FileVisits(core, (step) => files.patient(step))
  const pixels = new OpenPixels(file, visits, name)
  // It says now, and not with the first read, that the file is only open to write.
  await pixels.size(signal)
  return pixels
}
/** The file belongs to what `work` answers, or it is closed. */
async function owning<T>(file: ReadableFile, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    // The first error is the one to tell.
    await file.close().catch(nothing)
    throw error
  }
}

async function openPath({ files, steps }: Started, name: string): Promise<ReadableFile> {
  const { inRust } = files
  if (!inRust) throw failure(StoreErrno.NOSYS, name)
  mustHaveVolume(files)
  const found = await steps.look(name, true)
  if (!found) throw failure(StoreErrno.NOENT, name)
  // Before it is opened: whoever has the other side of a terminal would see somebody come and go.
  mustBeFile(found.type, name)
  // Something else can have the name by now. The page gets no end of a pipe, and `ready` looks at whatever else has been opened.
  const opening = steps.asOwner(name, nowhereElse, (rust, acts) =>
    rust.open(name, OpenFlag.READ, 0, { acts }),
  )
  const handle = await opening.catch((error: unknown) => {
    throw isErrno(error, Errno.ENXIO) ? failure(StoreErrno.INVAL, name) : error
  })
  const close = async (): Promise<void> => void (await steps.step(name, () => files.close(handle)))
  const own = inRust.descriptorOf(handle)
  if (own) return { ...own, close }
  // One of `/proc`, which is made while somebody reads it.
  await close()
  throw failure(StoreErrno.INVAL, name)
}

/** Opens a path as the page's other calls do. It rejects with nothing left open. */
export async function openPixelFile(
  page: Page,
  path: string,
  signal: AbortSignal,
): Promise<PixelFile> {
  try {
    const started = await unlessAborted(page.afterFileCalls(), signal)
    const name = toStore(path)
    // Whoever starts a program next waits until the file is open, but not for its contents.
    const file = await started.steps.run(() => openPath(started, name))
    return await owning(file, () => ready({ page, started, file, name, signal }))
  } catch (error) {
    throw errorOf(error, signal)
  }
}
/** The same for a reference that a listener has taken from a transfer. The file belongs to this call, also when it rejects. */
export async function retainPixelFile(
  page: Page,
  file: ReadableFile,
  signal: AbortSignal,
): Promise<PixelFile> {
  try {
    return await owning(file, async () => {
      const started = await unlessAborted(page.started, signal)
      return ready({ page, started, file, name: RECEIVED, signal })
    })
  } catch (error) {
    throw errorOf(error, signal)
  }
}
