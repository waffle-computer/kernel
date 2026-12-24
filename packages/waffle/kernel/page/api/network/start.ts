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
  // At the end it waits for the kernel's lock no longer than the files do.
  const patience = (): (() => boolean) => {
    const isTooLate = files.lastCalls.waiting(files.w)
    return () => isTooLate(false)
  }
  const outside = await Outside.start(kernel, undefined, patience)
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
  const end = async (): Promise<void> => {
    try {
      await local.end()
    } finally {
      await outside.stop()
    }
  }
  return { network, end }
}
