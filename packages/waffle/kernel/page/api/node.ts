/** The runtime without a page, under Node and Bun. Folders of the computer come in as mounts. */
import type { StartMachine } from "./page.ts"

/** The same as `startMachine` for a page, with the host's own Workers and files. A page's bundle has only `kernel/node/none.ts` here. */
export const startOnHost: StartMachine = async (...given) => {
  const { startMachine } = await import("#host")
  return startMachine(...given)
}
