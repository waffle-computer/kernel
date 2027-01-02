/** Names of other computers, servers of programs, sockets that end in the page, and the ways out. `kernel/sockets/` has what is built. */
import { memoizeLoad } from "../../../core/control/memoize-load.ts"
import type { Runtime } from "../../../runtime.ts"
import type { RunningNetwork } from "./network/start.ts"
import type { Page } from "./page.ts"
import type { GraphicsPrograms } from "./windows.ts"

export type NetworkApi = Pick<Runtime, "network">

/** For everything that needs the network. The first need of it starts it, for all others too. */
export type StartNetwork = () => Promise<RunningNetwork>

export function networkFor(
  page: Page,
  graphics: Pick<GraphicsPrograms, "isEligible">,
): StartNetwork {
  const { ending, started } = page
  let running: Promise<RunningNetwork> | undefined
  // A download that failed is asked for again.
  const load = memoizeLoad(async () => {
    const [all, { startNetwork }] = await Promise.all([started, import("./network/start.ts")])
    return startNetwork(all, page, graphics)
  })
  ending.onClose(async () => {
    const all = await running?.catch(() => undefined)
    await all?.end()
  })
  return () => (running = load())
}
export function networkOf({ ending }: Page, startNetwork: StartNetwork): NetworkApi {
  return {
    network: async () => {
      ending.mustGoOn()
      const { network } = await startNetwork()
      // The end may have begun meanwhile.
      ending.mustGoOn()
      return network
    },
  }
}
