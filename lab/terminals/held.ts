/** Main's relay client, as it is, on this side of the connections. The page and a Worker can hold them alike. */
import { createRelayConnect } from "../../packages/waffle-relay/src/tcp-client.ts"
import type { PageOwner, PageInRust } from "../../packages/waffle/kernel/core/page-in-rust.ts"
import { byName } from "./far.ts"
import { Outside } from "./outside.ts"

export interface Held {
  readonly endpoint: string
  readonly token: string
  /** The number of the Worker that holds them, or none for the page. */
  readonly worker?: number | undefined
}
const gateways = new Map<string, Promise<number>>()

/** The number of a gateway that leaves through this relay. There is one for each relay. */
export function gatewayThrough(kernel: PageOwner, { endpoint, token }: Held, core?: PageInRust): Promise<number> {
  const known = gateways.get(endpoint)
  if (known) return known
  const relay = createRelayConnect({ endpoint, getToken: () => token, carriers: ["websocket"] })
  const made = Outside.start(kernel, { core }).then((outside) => outside.gateway({ connect: byName(relay.connect) }))
  gateways.set(endpoint, made)
  return made
}
