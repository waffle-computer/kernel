/** Everything behind `runtime.network()`. The page loads it with the first call. */
import { Outside } from "../../../sockets/outside.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import { notBuilt, notBuiltLater } from "../not-built.ts"
import type { Page, Started } from "../page.ts"
import { LocalListeners } from "./local.ts"

export interface RunningNetwork {
  readonly network: RuntimeNetwork
  end(): Promise<void>
}

export async function startNetwork(
  { kernel, files }: Started,
  { directories, ending }: Page,
): Promise<RunningNetwork> {
  const outside = await Outside.start(kernel)
  const local = new LocalListeners(outside, files, directories)
  const network = Object.freeze<RuntimeNetwork>({
    runtimeId: crypto.randomUUID(),
    listenLocal: async (bind) => {
      ending.mustGoOn()
      return local.listen(bind)
    },
    lookup: notBuiltLater("network.lookup"),
    getListenerSnapshot: notBuilt("network.getListenerSnapshot"),
    subscribeListeners: notBuilt("network.subscribeListeners"),
    resolveListener: notBuilt("network.resolveListener"),
  })
  const end = (): Promise<void> => local.end().finally(() => outside.stop())
  return { network, end }
}
