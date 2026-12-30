/** `network().listenLocal`: sockets with a name in the file tree, where a service of the page answers programs. */
import type { Outside } from "../../../sockets/outside.ts"
import { reportLater } from "../../own/callbacks.ts"
import type { Directories } from "../../own/directories.ts"
import { LocalService } from "../../own/network/local-service.ts"
import type { SocketFile, SocketPlace } from "../../own/network/socket-file.ts"
import { SocketFileInRust } from "../../own/network/socket-file-in-rust.ts"
import { SocketFileInTypeScript } from "../../own/network/socket-file-in-typescript.ts"
import type { PageFiles } from "../../page-files.ts"
import type { LocalBind, RuntimeLocalListener } from "../../types/network.ts"
import { notBuiltLater } from "../not-built.ts"
import type { GraphicsPrograms } from "../windows.ts"
import { socketPlace } from "./input.ts"

/** So many programs may wait for the page, which can be busy. One that doesn't want to wait is told to try again only then. */
const MOST_WAITING = 256

interface Listening {
  readonly port: MessagePort
  close(): Promise<void>
}

export class LocalListeners {
  /** With those that are on their way. */
  private readonly all = new Set<Promise<Listening>>()

  constructor(
    private readonly outside: Outside,
    private readonly files: PageFiles,
    private readonly directories: () => Promise<Directories>,
    private readonly graphics: Pick<GraphicsPrograms, "isEligible">,
  ) {}

  async listen(bind: LocalBind): Promise<RuntimeLocalListener> {
    const starting = this.start(socketPlace(bind), () => this.all.delete(starting))
    this.all.add(starting)
    try {
      const { port, close } = await starting
      return listenerOf(port, close)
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
    const { outside } = this
    const file = await this.fileAt(place)
    try {
      const listener = await outside.listenAt(MOST_WAITING, (socket) => file.give(outside, socket))
      let closing: Promise<void> | undefined
      const close = (): Promise<void> => (closing ??= end().finally(gone))
      // Nobody else can use this listener any more, and its name would stay taken.
      const lost = (): void => void close().catch(reportLater)
      const service = new LocalService(outside, listener, this.graphics, lost)
      const end = async (): Promise<void> => {
        try {
          await service.close()
        } finally {
          await file.remove()
        }
      }
      return { port: service.port, close }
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

const later = (call: string): (() => Promise<never>) => notBuiltLater(`${call} of a local listener`)
function listenerOf(port: MessagePort, close: () => Promise<void>): RuntimeLocalListener {
  return Object.freeze({
    port,
    close,
    openFile: later("openFile"),
    createMemfd: later("createMemfd"),
    retainReadFileHandle: later("retainReadFileHandle"),
    closeReadFileHandle: later("closeReadFileHandle"),
    createPipe: later("createPipe"),
    readPipe: later("readPipe"),
    writePipe: later("writePipe"),
    release: later("release"),
  })
}
