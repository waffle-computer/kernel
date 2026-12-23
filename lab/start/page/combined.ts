/** The joined prototype as it is, with its own page. */
import { System } from "../../combined/page.ts"
import type { Spread } from "../../combined/host.ts"
import { EXTERNAL, type Guest } from "./guest.ts"
import { measurePage } from "./page.ts"

void measurePage((query): Guest => {
  let system: System
  const sh = async (script: string): Promise<string> => (await system.call<{ out: string }>("sh", [script])).out
  return {
    meta: {},
    async boot() {
      system = await System.boot({ volume: query.get("fs") === "opfs" ? "combined" : undefined, host: { spread: "none" as Spread } })
      const out = await sh("echo READY")
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)}`)
    },
    external: () => sh(EXTERNAL),
  }
})
