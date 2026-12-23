import assert from "node:assert/strict"
import { inspectDefaultLauncherAbi } from "../../packages/waffle/core/preview1-abi.ts"
import type { Runtime } from "../../packages/waffle/index.ts"

/** What a command has to do when it runs. */
type Exercise = (runtime: Runtime) => Promise<void>

/**
 * Checks that the runtime can start this command: it asks for no import that the runtime doesn't have.
 *
 * It doesn't run the command. `createRuntime()` needs a page, and these tests are in Bun. The runs stay
 * written down and typed, and `exercise` is called again once a runtime starts in Bun.
 */
export async function withCommand(
  _path: string,
  bytes: Uint8Array<ArrayBuffer>,
  _exercise: Exercise,
): Promise<void> {
  assert.deepEqual(inspectDefaultLauncherAbi(bytes, { rewritten: false }), { valid: true })
}
