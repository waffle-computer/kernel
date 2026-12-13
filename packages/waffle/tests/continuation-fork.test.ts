import { describe, test } from "bun:test"
import { join } from "node:path"
import { loadContinuationHost } from "./continuation-fork-assets.js"
import { continuationCases } from "./continuation-fork-matrix.js"
import { retirementCases } from "./continuation-fork-retirement.js"

const CASE_TIMEOUT_MS = 120_000
/** Leaves the parent test time to report a killed fresh process. */
const FRESH_PROCESS_TIMEOUT_MS = 110_000
const directory = process.env.WAFFLE_CONTINUATION_FIXTURES
/** Set only in the fresh process that runs one `freshPage` case. */
const only = process.env.WAFFLE_CONTINUATION_CASE

const cases = continuationCases.concat(retirementCases)
const selected = only === undefined ? cases : cases.filter(({ name }) => name === only)
if (only !== undefined && selected.length !== 1)
  throw new Error(`Unknown continuation case ${only}`)

/** The memory ledger is process-wide under Bun, so a fresh process is a fresh page. */
async function inFreshProcess(name: string) {
  const child = Bun.spawn([process.execPath, "test", import.meta.path], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, WAFFLE_CONTINUATION_CASE: name },
    stdout: "pipe",
    stderr: "pipe",
    timeout: FRESH_PROCESS_TIMEOUT_MS,
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const output = `${stderr}${stdout}`
  if (code !== 0 || !/^ 1 pass$/m.test(output) || !/^ 0 fail$/m.test(output))
    throw new Error(
      `${name} failed in a fresh process (exit ${code}, ${child.signalCode})\n${output}`,
    )
}

describe.skipIf(!directory)("installed continuation fork", () => {
  const host = () =>
    loadContinuationHost(
      {
        fs: new URL("../browser/fs-worker.ts", import.meta.url).href,
        notification: new URL("../browser/notification-worker.ts", import.meta.url).href,
        processOwner: new URL("../browser/process-owner-worker.ts", import.meta.url).href,
        preview1: new URL("../browser/preview1-worker.ts", import.meta.url).href,
      },
      async (file) => new Uint8Array(await Bun.file(join(directory!, file)).arrayBuffer()),
    )
  let loaded: ReturnType<typeof host> | undefined
  for (const entry of selected) {
    const fresh = entry.freshPage && only === undefined
    const run = fresh
      ? () => inFreshProcess(entry.name)
      : async () => entry.run(await (loaded ??= host()))
    test(entry.name, run, CASE_TIMEOUT_MS)
  }
})
