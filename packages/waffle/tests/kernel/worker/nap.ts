/** A program that sleeps once, written by hand so that it asks for exactly this time. */
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { sceneOf } from "../scene.ts"
import { build, call, constant, DROP } from "./module.ts"

const MONOTONIC = 1
const NS_PER_MS = 1_000_000
export const sleeper = (seconds: bigint, ns = 0): Uint8Array<ArrayBuffer> =>
  build({
    imports: [
      {
        module: "runtime_proc",
        name: "clock_nanosleep",
        params: [I32, I32, I32, I32],
        results: [I32],
      },
    ],
    functions: [
      {
        code: [constant(MONOTONIC), constant(0), constant(0), constant(0), call(0), DROP].flat(),
        export: "_start",
      },
    ],
    pages: 1,
    data: [{ at: 0, bytes: new Uint8Array(new BigInt64Array([seconds, BigInt(ns)]).buffer) }],
  })

/** With a part of a millisecond, which a timer drops. */
export const NAP_MS = 20.3
export async function putNap(host: SuspendHost): Promise<void> {
  const { root } = await sceneOf(host)
  root.put("/usr/bin/nap", sleeper(0n, NAP_MS * NS_PER_MS), 0o755)
}
