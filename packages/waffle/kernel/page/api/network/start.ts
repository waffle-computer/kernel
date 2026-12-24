/** Everything behind `runtime.network()`. The page loads it with the first call. */
import { Outside } from "../../../sockets/outside.ts"
import { ServerList } from "../../own/network/server-list.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import { notBuiltLater } from "../not-built.ts"
import type { Page, Started } from "../page.ts"
import { LocalListeners } from "./local.ts"

export interface RunningNetwork {
  readonly network: RuntimeNetwork
  end(): Promise<void>
}

export async function startNetwork(
  { kernel, files, notices }: Started,
  { directories, ending }: Page,
): Promise<RunningNetwork> {
  const outside = await Outside.start(kernel)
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
    lookup: notBuiltLater("network.lookup"),
    getListenerSnapshot: () => servers.look(),
    subscribeListeners: (callback) => {
      ending.mustGoOn()
      return servers.subscribe(callback)
    },
    resolveListener: (handle) => servers.resolve(handle),
  })
  const end = (): Promise<void> => local.end().finally(() => outside.stop())
  return { network, end }
}
