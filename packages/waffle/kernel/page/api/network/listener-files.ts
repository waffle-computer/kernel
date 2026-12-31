/** What the files and pipes of a listener are made of: descriptors of the page's socket process, and the page's one reader of pixels. */
import { ENOTSUP } from "../../../../core/control/errno.ts"
import { FileVisits } from "../../../shared-memory/files/visit.ts"
import type { Outside } from "../../../sockets/outside.ts"
import { KernelError } from "../../../tables/kernel-error.ts"
import {
  ListenerFiles,
  type LoadPixels,
  type Transfers as AnyTransfers,
} from "../../own/network/service/files.ts"
import { type ReadableFile, Transfers } from "../../own/network/transfers/transfers.ts"
import type { Page, Started } from "../page.ts"
import { pixelsFor } from "../pixels/registry.ts"
import type { ListenerParts } from "./local.ts"

const refuse = (): never => {
  throw new KernelError(ENOTSUP, "only the core in Rust has files for a listener")
}
/** With the core in TypeScript, a listener has only bytes. */
const NONE: AnyTransfers<ReadableFile> = {
  openFile: refuse,
  createMemfd: refuse,
  createPipe: refuse,
  readPipe: refuse,
  writePipe: refuse,
  readAt: refuse,
  pin: refuse,
  release: refuse,
  adopt: refuse,
  end: () => Promise.resolve(),
}

export function filesOfListeners(
  { bring, core, files, image, kernel, notices }: Started,
  page: Page,
  { slot }: Outside,
): ListenerParts["filesFor"] {
  const { directories, supplies } = page
  const pixels = pixelsFor(page)
  const loadPixels: LoadPixels<ReadableFile> = async () => {
    const reads = await pixels.load()
    // It has come with the reader, so this asks the server for nothing.
    const { retainPixelFile } = await import("../pixels/start.ts")
    return {
      retain: (acquire, stop) =>
        reads.retain(async () => retainPixelFile(page, await acquire(), stop)),
      closeReadFileHandle: (file) => reads.closeReadFileHandle(file),
    }
  }
  const world = core && {
    bring,
    core,
    directories,
    files,
    image,
    kernel,
    lost: page.life.ownership.lost,
    notices,
    slot,
    supplies,
    visits: new FileVisits(core, (step) => files.patient(step)),
  }
  return (user) => {
    const transfers = world ? new Transfers(world) : NONE
    return new ListenerFiles(transfers, loadPixels, user, page.ending.signal)
  }
}
