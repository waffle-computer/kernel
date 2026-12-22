/** The same test program on today's kernel, under Bun, for comparison. Usage: bun main.ts NAME, which prints one line of JSON. */
import { readFile } from "node:fs/promises"
import { PROGRAMS } from "../combined/places.ts"
import { fixtures, WAFFLE } from "./fixtures.ts"
import type { Outcome } from "./kernel.ts"
import { BUILT } from "./places.ts"

/** A checkout of main, which needs `interrupt/wafflify.wasm` from its build. */
const MAIN = process.env.LAB_MAIN ?? WAFFLE
const { parsePreparedReceipt } = (await import(`${MAIN}/interrupt/prepared.ts`)) as typeof import("../../packages/waffle/interrupt/prepared.ts")
const { ProcessExitKind } = (await import(`${MAIN}/proc/types.ts`)) as typeof import("../../packages/waffle/proc/types.ts")
const { defineProgramPackage, installPrograms } = (await import(`${MAIN}/programs/index.ts`)) as typeof import("../../packages/waffle/programs/index.ts")
const { createRuntime } = (await import(`${MAIN}/runtime.ts`)) as typeof import("../../packages/waffle/runtime.ts")

/** The release with the bytes that the receipts in `PROGRAMS` are for. */
const RELEASE = process.env.LAB_RELEASE ?? "/work/cache/waffle-redesign/release-43"
const HELPERS = { dash: "/bin/sh", cat: "/bin/cat", echo: "/bin/echo", ls: "/bin/ls" }
const [name] = process.argv.slice(2) as [string]
const fixture = fixtures().find((one) => one.name === name)
if (!fixture) throw new Error(`no test program ${name}`)
const browser = `${MAIN}/browser`
const runtime = createRuntime({
  workers: { fs: new URL(`file://${browser}/fs-worker.ts`), processOwner: new URL(`file://${browser}/process-owner-worker.ts`) },
  filesystem: { storage: "memory" },
})
const receipts = JSON.parse(await readFile(`${PROGRAMS}/manifest.json`, "utf8")) as { programs: { id: string; prepared: unknown }[] }
const helpers = name === "libc-popen" ? Object.entries(HELPERS) : []
const programs = [{ path: `/bin/${name}`, file: `${BUILT}/${name}.wasm`, receipt: JSON.parse(await readFile(`${BUILT}/${name}.json`, "utf8")) as unknown }].concat(
  helpers.map(([id, path]) => ({ path, file: `${RELEASE}/${id}.wasm`, receipt: receipts.programs.find((program) => program.id === id)!.prepared })),
)
await installPrograms(runtime, [
  defineProgramPackage({
    name,
    programs: programs.map(({ path, file, receipt }) => ({ path, source: async () => new Uint8Array(await readFile(file)), prepared: parsePreparedReceipt(receipt) })),
  }),
])
const started = performance.now()
const limit = { limitBytes: 1 << 20 }
const { exit, stdout, stderr } = await runtime.run(`/bin/${name}`, fixture.argv, {
  cwd: "/", env: { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C", ...fixture.env }, stdout: limit, stderr: limit,
})
const text = new TextDecoder()
const exited = exit?.kind === ProcessExitKind.EXITED
const outcome: Outcome = {
  name, out: text.decode(stdout.bytes), err: text.decode(stderr.bytes), code: exited ? exit.code : 0, signal: exited ? 0 : (exit?.code ?? -1), ms: performance.now() - started, wrong: [],
}
await Bun.write(Bun.stdout, `${JSON.stringify(outcome)}\n`)
process.exit(0)
