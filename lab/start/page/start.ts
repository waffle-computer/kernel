/** This prototype. The query says how it starts, so that every step can be compared. */
import type { Spread } from "../../combined/host.ts"
import { Runtime } from "../runtime.ts"
import { EXTERNAL, type Guest } from "./guest.ts"
import { measurePage } from "./page.ts"
// Made by the server that serves this page.
import packed from "packed-programs"

/** What else a page fetches and does once the first command is over. */
const WARMTH = {
  none: undefined,
  clear: { programs: ["clear"] },
  run: { programs: ["clear"], script: "clear; clear; clear; clear", times: 5 },
} as const

void measurePage((query): Guest => {
  const warm = WARMTH[(query.get("warm") ?? "none") as keyof typeof WARMTH]
  let runtime: Runtime
  return {
    meta: { warm: query.get("warm") },
    async boot() {
      runtime = new Runtime({
        programs: packed, base: "/start/", volume: query.get("fs") === "opfs" ? "start" : undefined,
        inTurn: query.has("turn"), stay: query.has("stay"), warm, workers: Number(query.get("workers") ?? 1), spread: (query.get("spread") ?? "none") as Spread,
      })
      const { out, err } = await runtime.sh(["-c", "echo READY"])
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)} ${err}`)
    },
    external: async () => (await runtime.sh(["-c", EXTERNAL])).out,
    settled: async () => warm && runtime.warmed,
    marks: () => runtime.marks,
  }
})
