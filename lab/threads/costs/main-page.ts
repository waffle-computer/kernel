/** Main's runtime with the program that times system calls, for `run.ts`. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"

const ENV = { PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", LC_ALL: "C" }
const DEADLINE_MS = 120_000
const decoder = new TextDecoder()

async function boot(big: number): Promise<Runtime> {
  const [program, receipt] = await Promise.all(["wasm", "json"].map((kind) => fetch(`/main-programs/costs.${kind}`)))
  const rt = createRuntime({ filesystem: { storage: "memory" }, preparedReceipts: [(await receipt!.json()) as PreparedReceipt] })
  for (const dir of ["/usr/bin", "/work", "/tmp"]) await rt.filesystem.mkdirp(dir)
  await rt.filesystem.writeFile("/usr/bin/costs", new Uint8Array(await program!.arrayBuffer()), { mode: 0o755 })
  await rt.filesystem.writeFile("/work/big", new Uint8Array(big).fill(1), { mode: 0o644 })
  return rt
}
let runtime: Promise<Runtime> | undefined

/** The times that `costs` prints, in milliseconds. */
async function costs(big: number, args: string[]): Promise<number[]> {
  const rt = await (runtime ??= boot(big))
  const { exit, stdout, stderr } = await rt.run("/usr/bin/costs", args, { env: ENV, cwd: "/work", deadlineMs: DEADLINE_MS })
  if (exit?.kind !== "exited" || exit.code !== 0) throw new Error(`costs ${args.join(" ")}: ${JSON.stringify(exit)} ${decoder.decode(stderr.bytes)}`)
  return decoder.decode(stdout.bytes).trim().split("\n").map(Number)
}
Object.assign(globalThis, { costs })
