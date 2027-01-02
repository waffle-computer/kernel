/** What the files and pipes of a listener are made of: descriptors of the page's socket process, and the page's one reader of pixels. */
import { FileVisits } from "../../../shared-memory/files/visit.ts"
import type { Outside } from "../../../sockets/outside.ts"
import { ListenerFiles, type LoadPixels } from "../../own/network/service/files.ts"
import { type ReadableFile, Transfers } from "../../own/network/transfers/transfers.ts"
import type { Page, Started } from "../page.ts"
import { pixelsFor } from "../pixels/registry.ts"
import type { ListenerParts } from "./local.ts"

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
  const world = {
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
  return (user) => new ListenerFiles(new Transfers(world), loadPixels, user, page.ending.signal)
}
