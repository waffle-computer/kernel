/** Everything behind `runtime.network()`. The page loads it with the first call. */
import { Outside } from "../../../sockets/outside.ts"
import { ServerList } from "../../own/network/server-list.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import type { Page, Started } from "../page.ts"
import { LocalListeners } from "./local.ts"
import { lookupIn } from "./lookup.ts"

export interface RunningNetwork {
  readonly network: RuntimeNetwork
  end(): Promise<void>
}

export async function startNetwork(
  { kernel, files, store, notices }: Started,
  { directories, ending }: Page,
): Promise<RunningNetwork> {
  // At the end it waits for the kernel's lock no longer than the files do.
  const patience = (): (() => boolean) => {
    const isTooLate = files.lastCalls.waiting(files.w)
    return () => isTooLate(false)
  }
  const outside = await Outside.start(kernel, undefined, patience)
  const local = new LocalListeners(outside, files, directories)
  const runtimeId = crypto.randomUUID()
  const servers = new ServerList(runtimeId, kernel, outside, notices)
  ending.signal.addEventListener("abort", () => servers.end(), { once: true })
  const network = Object.freeze<RuntimeNetwork>({
    runtimeId,
    listenLocal: async (bind) => {
      ending.mustGoOn()
      return local.listen(bind)
    },
    lookup: lookupIn(store.contents, ending),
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
  return { network, end }
}
