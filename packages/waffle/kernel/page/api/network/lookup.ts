import { settleGate } from "../../../../browser/net/lookup/lookup-gate.ts"
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import type { Ending } from "../../own/ending.ts"
import type { Contents } from "../../own/files/contents.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import { lookupOf } from "./input.ts"

/** The first lookup loads what it needs. */
export function lookupIn(contents: Contents, ending: Ending): RuntimeNetwork["lookup"] {
  const load = memoizeLoad(async () => {
    const { NameService } = await import("../../own/network/name-service.ts")
    return new NameService(contents)
  })
  // Not `async`: the caller has the promise that an abort settles, without another one around it.
  return (hostname, options) => {
    try {
      const { request, egress, signal } = lookupOf(hostname, options)
      return settleGate(signal, ending.signal, async (stop) => {
        const names = await load()
        return names.find(request, egress, stop)
      })
    } catch (error) {
      return Promise.reject(error as Error)
    }
  }
}
