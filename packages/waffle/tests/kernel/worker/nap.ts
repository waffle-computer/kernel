/** A program that sleeps for a short time, written by hand because no `sleep` is among the usual ones. */
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { build, call, constant, DROP } from "./module.ts"

const MONOTONIC = 1
/** With a part of a millisecond, which a timer drops. */
export const NAP_MS = 20.3
const NS_PER_MS = 1_000_000
const program = build({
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
  // A `timespec`: the seconds in eight bytes, then the nanoseconds.
  data: [{ at: 0, bytes: new Uint8Array(new Uint32Array([0, 0, NAP_MS * NS_PER_MS, 0]).buffer) }],
})
export const putNap = ({ files }: SuspendHost): Promise<unknown> =>
  files.put("/usr/bin/nap", program, 0o755)
