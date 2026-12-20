import assert from "node:assert/strict"
import { availableParallelism } from "node:os"
import { WASI_THREADS_TARGET } from "../../../../tools/program-build-tools.ts"
import { runIsolatedPages } from "../isolated-page-runner.js"
import { runtimeHostRoutes } from "../runtime-host-sources.js"
import { execute, type Scenario } from "./page.js"
import { Program, targets } from "./programs.js"

const uncaught = { args: ["uncaught"], uncaught: true, stderr: "Uncaught WebAssembly.Exception\n" }
const cases: Scenario[] = []
for (const target of targets) {
  const file = (program: string) => `${target}/${program}`
  cases.push(
    { file: file(Program.Features), stdout: "features ok\n", stderr: "cross-TU\n", marker: true },
    { file: file(Program.Features), ...uncaught },
    { file: file(Program.Mixed), stdout: "caught 2\n" },
    { file: file(Program.Lto), stdout: "caught 2\n" },
    { file: file(Program.NoExceptions), args: ["noeh"], stdout: "noeh\n" },
    { file: file(Program.Legacy), refused: true },
    { file: file(Program.Parse), args: ["input.yaml"], stdout: "answer: 42\n" },
    { file: file(Program.Parse), stdin: "[1,2,3]", stdout: "[1, 2, 3]\n" },
    {
      file: file(Program.Parse),
      stdin: "[",
      stderr: "yaml-cpp: error at line 1, column 1: end of sequence flow not found\n",
    },
  )
  if (target === WASI_THREADS_TARGET)
    cases.push(
      { file: file(Program.Threads), threads: 2, stdout: "caught 2, destroyed 2\n" },
      { file: file(Program.Threads), threads: 1, ...uncaught },
    )
}

function report(engine: string, completed: number) {
  assert.equal(completed, cases.length)
  console.log(`${engine}: ${completed} C++20 and yaml-cpp cases passed`)
}

const PARALLEL_ENGINE_MIN_CPUS = 8

export async function matrix(fixtures: Map<string, Uint8Array<ArrayBuffer>>, bunOnly: boolean) {
  assert.deepEqual(new Set(fixtures.keys()), new Set(cases.map((row) => row.file)))
  report("bun", await execute(cases, fixtures))
  if (bunOnly) return
  await runIsolatedPages({
    label: "cpp-conformance",
    names: ["chromium", "firefox", "webkit"],
    parallelEngines: availableParallelism() >= PARALLEL_ENGINE_MIN_CPUS,
    scratchRoot: process.env.WASI_LIBC_SCRATCH_ROOT,
    port: 0,
    sources: { ...runtimeHostRoutes, "/cpp.js": "cpp-conformance/page.ts" },
    route(path, headers) {
      const bytes = fixtures.get(path.slice(1))
      if (bytes)
        return new Response(bytes, { headers: { ...headers, "Content-Type": "application/wasm" } })
    },
    async evaluate(page, { engine }) {
      const completed = await page.evaluate(async (rows) => {
        const suite = (await import("/cpp.js" as string)) as typeof import("./page.js")
        return suite.execute(rows)
      }, cases)
      report(engine, completed)
    },
  })
}
