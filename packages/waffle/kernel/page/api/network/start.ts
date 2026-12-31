/** Everything behind `runtime.network()`. The page loads it with the first call. */
import { Errno } from "../../../tables/layout.ts"
import { FULL, Outside, SocketError } from "../../../sockets/outside.ts"
import { KernelError } from "../../../tables/kernel-error.ts"
import { ServerList } from "../../own/network/server-list.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import type { Page, Started } from "../page.ts"
import type { GraphicsPrograms } from "../windows.ts"
import { filesOfListeners } from "./listener-files.ts"
import { LocalListeners } from "./local.ts"
import { lookupIn } from "./lookup.ts"
import type { OpenGateway } from "./way-out.ts"

export interface RunningNetwork {
  readonly network: RuntimeNetwork
  readonly openGateway: OpenGateway
  end(): Promise<void>
}

export async function startNetwork(
  started: Started,
  page: Page,
  graphics: Pick<GraphicsPrograms, "isEligible">,
): Promise<RunningNetwork> {
  const { core, kernel, files, notices } = started
  const { directories, ending, later } = page
  // At the end it waits for the kernel's lock no longer than the files do.
  const patience = (): (() => boolean) => {
    const isTooLate = files.lastCalls.waiting(files.w)
    return () => isTooLate(false)
  }
  const outside = await Outside.start(kernel, { patience, core })
  const filesFor = filesOfListeners(started, page, outside)
  const local = new LocalListeners(outside, files, directories, { filesFor, graphics })
  const runtimeId = crypto.randomUUID()
  const servers = new ServerList(runtimeId, kernel, outside, notices)
  ending.signal.addEventListener("abort", () => servers.end(), { once: true })
  const network = Object.freeze<RuntimeNetwork>({
    runtimeId,
    listenLocal: async (bind) => {
      ending.mustGoOn()
      return local.listen(bind)
    },
    lookup: lookupIn(later, ending, core !== undefined),
    getListenerSnapshot: () => servers.look(),
    subscribeListeners: (callback) => {
      ending.mustGoOn()
      return servers.subscribe(callback)
    },
    resolveListener: (handle) => servers.resolve(handle),
  })
  const end = async (): Promise<void> => {
    try {
      await local.end()
    } finally {
      await outside.stop()
    }
  }
  const openGateway: OpenGateway = async (egress) => {
    const number = await outside.gateway(egress).catch(likeAnyStart)
    return { number, close: () => outside.closeGateway(number) }
  }
  return { network, openGateway, end }
}

/** The kernel's reason why a command can't begin. Commands say in one way that a table is full, whichever it is. */
function likeAnyStart(error: unknown): never {
  if (!(error instanceof SocketError)) throw error
  throw new KernelError(FULL.has(error.errno) ? Errno.AGAIN : error.errno, "no way out")
}
