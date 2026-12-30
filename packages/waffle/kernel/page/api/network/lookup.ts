import { settleGate } from "../../../../browser/net/lookup/lookup-gate.ts"
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import type { Ending } from "../../own/ending.ts"
import type { RuntimeNetwork } from "../../types/network.ts"
import type { Later } from "../later.ts"
import { lookupOf } from "./input.ts"

/** The first lookup loads what it needs. `hasMapped` as `NameService` has it. */
export function lookupIn(
  later: Pick<Later, "files" | "calls">,
  ending: Ending,
  hasMapped: boolean,
): RuntimeNetwork["lookup"] {
  const load = memoizeLoad(async () => {
    const [{ store }, { NameService }] = await Promise.all([
      later.files(),
      import("../../own/network/name-service.ts"),
    ])
    return new NameService(store.contents, hasMapped)
  })
  // Not `async`: the caller has the promise that an abort settles, without another one around it.
  return (hostname, options) => {
    try {
      const { request, egress, signal } = lookupOf(hostname, options)
      return settleGate(signal, ending.signal, async (stop) => {
        const [names] = await Promise.all([load(), later.calls.done()])
        return names.find(request, egress, stop)
      })
    } catch (error) {
      return Promise.reject(error as Error)
    }
  }
}
