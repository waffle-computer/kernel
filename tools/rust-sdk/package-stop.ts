// `package.test.ts` runs this in a consumer, from Bun and from Node: it aborts one install of the
// packaged SDK at a chosen moment. The install must fail with the reason it was stopped for.
import assert from "node:assert/strict"
import { existsSync, readdirSync } from "node:fs"
import { setImmediate } from "node:timers/promises"
import { installRustSdk } from "@waffle-os/runtime/tooling"

/** When the install is aborted. */
export const StopAt = {
  /** Before the call. */
  Start: "start",
  /** While it writes the packaged files. */
  Unpack: "unpack",
  /** Once the hanging tool has written its marker. */
  Tool: "tool",
} as const
export type StopAt = (typeof StopAt)[keyof typeof StopAt]

async function stopInstall(stage: StopAt, directory: string, marker: string) {
  const reached: Record<StopAt, () => boolean> = {
    [StopAt.Start]: () => true,
    // Every file takes at least one turn of the event loop, so a look each turn comes in time.
    [StopAt.Unpack]: () =>
      existsSync(directory) && readdirSync(directory).some((name) => name.includes(".staging.")),
    [StopAt.Tool]: () => existsSync(marker),
  }
  const controller = new AbortController()
  const reason = new Error("stopped by the test")
  if (stage === StopAt.Start) controller.abort(reason)
  let isSettled = false
  const outcome = installRustSdk({ directory, signal: controller.signal })
    .catch((error: unknown) => error)
    .finally(() => {
      isSettled = true
    })
  while (!isSettled && !reached[stage]()) await setImmediate()
  controller.abort(reason)
  assert.equal(await outcome, reason)
}

if (import.meta.main) {
  const [stage, directory, marker] = process.argv.slice(2)
  await stopInstall(stage as StopAt, directory, marker)
}
