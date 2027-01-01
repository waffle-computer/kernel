/** A program that sleeps once, written by hand so that it asks for exactly this time. */
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { sceneOf } from "../scene.ts"
import { build } from "./module.ts"
import { SLEEP, sleepFor, timeOf } from "./sleep.ts"

const NS_PER_MS = 1_000_000
export const sleeper = (seconds: bigint, ns = 0): Uint8Array<ArrayBuffer> =>
  build({
    imports: [SLEEP],
    functions: [{ code: sleepFor(0, 0), export: "_start" }],
    pages: 1,
    data: [{ at: 0, bytes: timeOf(seconds, ns) }],
  })

/** With a part of a millisecond, which a timer drops. */
export const NAP_MS = 20.3
export async function putNap(host: SuspendHost): Promise<void> {
  const { root } = await sceneOf(host)
  root.put("/usr/bin/nap", sleeper(0n, NAP_MS * NS_PER_MS), 0o755)
}
