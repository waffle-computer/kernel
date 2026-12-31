/** `network().listenLocal`: sockets with a name in the file tree, where a service of the page answers programs. */
import type { Outside } from "../../../sockets/outside.ts"
import { reportLater } from "../../own/callbacks.ts"
import type { Directories } from "../../own/directories.ts"
import { LocalService } from "../../own/network/local-service.ts"
import type { ListenerFiles } from "../../own/network/service/files.ts"
import type { SocketFile, SocketPlace } from "../../own/network/socket-file.ts"
import { SocketFileInRust } from "../../own/network/socket-file-in-rust.ts"
import { SocketFileInTypeScript } from "../../own/network/socket-file-in-typescript.ts"
import type { PageFiles } from "../../page-files.ts"
import type { LocalBind, RuntimeLocalListener } from "../../types/network.ts"
import type { GraphicsPrograms } from "../windows.ts"
import { socketPlace } from "./input.ts"

/** So many programs may wait for the page, which can be busy. One that doesn't want to wait is told to try again only then. */
const MOST_WAITING = 256

interface Listening {
  readonly port: MessagePort
  readonly files: ListenerFiles
  close(): Promise<void>
}

/** What a listener has beside its socket. */
export interface ListenerParts {
  /** The files and pipes of a new listener, whose service acts as this user. */
  readonly filesFor: (user: Pick<SocketPlace, "uid" | "gid">) => ListenerFiles
  readonly graphics: Pick<GraphicsPrograms, "isEligible">
}

export class LocalListeners {
  /** With those that are on their way. */
  private readonly all = new Set<Promise<Listening>>()

  constructor(
    private readonly outside: Outside,
    private readonly files: PageFiles,
    private readonly directories: () => Promise<Directories>,
    private readonly parts: ListenerParts,
  ) {}

  async listen(bind: LocalBind): Promise<RuntimeLocalListener> {
    const starting = this.start(socketPlace(bind), () => this.all.delete(starting))
    this.all.add(starting)
    try {
      return listenerOf(await starting)
    } catch (error) {
      this.all.delete(starting)
      throw error
    }
  }
  /** Closes those that are still there. No new ones come by then. */
  async end(): Promise<void> {
    const started = await Promise.allSettled(this.all)
    const closed = await Promise.allSettled(
      started.map((one) => (one.status === "fulfilled" ? one.value.close() : undefined)),
    )
    const failed = closed.find((one) => one.status === "rejected")
    if (failed) throw failed.reason
  }

  /** `gone` hears of the end of one that has started. */
  private async start(place: SocketPlace, gone: () => void): Promise<Listening> {
    const { outside, parts } = this
    const { graphics } = parts
    const file = await this.fileAt(place)
    try {
      const listener = await outside.listenAt(MOST_WAITING, (socket) => file.give(outside, socket))
      let closing: Promise<void> | undefined
      const close = (): Promise<void> => (closing ??= end().finally(gone))
      // Nobody else can use this listener any more, and its name would stay taken.
      const lost = (): void => void close().catch(reportLater)
      const files = parts.filesFor(place)
      const service = new LocalService(outside, listener, { files, graphics, lost })
      const end = async (): Promise<void> => {
        try {
          await service.close()
        } finally {
          await file.remove()
        }
      }
      return { port: service.port, files, close }
    } catch (error) {
      await file.remove()
      throw error
    }
  }
  private async fileAt(place: SocketPlace): Promise<SocketFile> {
    const { files } = this
    const directories = await this.directories()
    return files.inRust
      ? SocketFileInRust.at(files, files.inRust, directories, place)
      : SocketFileInTypeScript.at(files, directories, place)
  }
}

function listenerOf({ port, files, close }: Listening): RuntimeLocalListener {
  return Object.freeze<RuntimeLocalListener>({
    port,
    close,
    openFile: (directory, name) => files.openFile(directory, name),
    createMemfd: (bytes, options) => files.createMemfd(bytes, options),
    retainReadFileHandle: (handle) => files.retainReadFileHandle(handle),
    closeReadFileHandle: (file) => files.closeReadFileHandle(file),
    createPipe: () => files.createPipe(),
    readPipe: (handle, maxBytes, signal) => files.readPipe(handle, maxBytes, signal),
    writePipe: (handle, data, signal) => files.writePipe(handle, data, signal),
    release: (handle) => files.release(handle),
  })
}
