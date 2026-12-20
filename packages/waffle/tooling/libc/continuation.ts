import { THREADED_GUEST } from "../../tests/continuation-threaded.ts"
import {
  CONTINUATION_MANIFEST,
  type ContinuationAsset,
} from "../../tests/continuation-fork-assets.ts"
import { mkdtempSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  prepareContinuations,
  verifyNativeContinuations,
} from "../../tests/continuation-fork-tooling.ts"
import type { ForkToolRunner } from "../../tests/fork-libc-tooling.ts"

/** The raw fixture directory may be a read-only cache. All generated files
 * and native working directories belong to this invocation's scratch root. */
export async function prepareContinuationGate(
  ctx: ForkToolRunner,
  scratch: string,
  signal: AbortSignal,
) {
  const output = mkdtempSync(join(ctx.root, "continuations-"))
  await verifyNativeContinuations(ctx, signal)
  await prepareContinuations(ctx.fixtures, output)
  const assets: ContinuationAsset[] = JSON.parse(
    readFileSync(join(output, CONTINUATION_MANIFEST), "utf8"),
  )
  if (!assets.some(({ name, receipt }) => name === THREADED_GUEST && receipt?.fork))
    throw new Error("Missing prepared threaded continuation fixture")
  return forkVerification(ctx, scratch, output)
}

export function forkVerification(
  { run, fixtures }: Pick<ForkToolRunner, "run" | "fixtures">,
  scratch: string,
  continuationDir: string,
) {
  const env = {
    ...process.env,
    WASI_LIBC_SCRATCH_ROOT: scratch,
    WAFFLE_LIBC_FIXTURES: fixtures,
    WAFFLE_CONTINUATION_FIXTURES: continuationDir,
  }
  return {
    host: () =>
      run(
        [
          "bun",
          "test",
          "--parallel=3",
          "./tests/continuation-fork.test.ts",
          "./tests/continuation-launch.test.ts",
          "./tests/continuation-release.test.ts",
        ],
        env,
      ),
    browsers: () =>
      run(["bun", "tests/fork-libc-browser-runner.ts", "chromium", "firefox", "webkit"], env),
  }
}
