/** Names of other computers, servers of programs, sockets that end in the page, and the ways out. `kernel/sockets/` has what is built. */
import type { Runtime } from "../../../runtime.ts"
import { notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type NetworkApi = Pick<Runtime, "network">

export function networkOf(_page: Page): NetworkApi {
  return { network: notBuiltLater("network") }
}
