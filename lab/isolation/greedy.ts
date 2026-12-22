/**
 * Programs that take as much memory as they get, one and then twelve. Can the shell go on while they grow and
 * afterwards, and what happens once they are killed? Usage: bun greedy.ts ENGINE...
 */
import { type Engine, type Lab, openLab } from "../combined/browsers.ts"
import { GREEDY } from "./hog-programs.ts"

const REST_MS = 2000
const LONGEST_MS = 20_000
const PROBES = 5
const PROBE = "clear >/dev/null; echo $?; echo a | cat | cat"
interface Result { readonly status: number; readonly out: string; readonly err: string; readonly ms: number }

async function sh(lab: Lab, script: string): Promise<string> {
  const got = await Promise.race([lab.call<Result>("sh", script).catch((error: unknown) => String(error)), Bun.sleep(LONGEST_MS)])
  if (typeof got !== "object") return got ?? `nothing for ${LONGEST_MS / 1000} s`
  return `${got.ms.toFixed(1)} ms, says ${JSON.stringify((got.out + got.err).slice(0, 160))}`
}
async function beside(lab: Lab, hogs: number): Promise<void> {
  const say = async (when: string, script: string): Promise<void> => console.log(`${lab.engine} ${lab.version} | ${hogs} hogs | ${when} | ${await sh(lab, script)}`)
  await lab.reload()
  await lab.call("boot", { workers: 1, warm: 1, host: { spread: "none" } })
  await lab.run(`globalThis.lab("put", "/work/h", Uint8Array.from(atob("${Buffer.from(GREEDY).toString("base64")}"), (c) => c.charCodeAt(0)), 0o755)` as never)
  await say("before", PROBE)
  await lab.call("hogStart", `i=0; while [ $i -lt ${hogs} ]; do /work/h & echo $! >>/work/pids; i=$((i+1)); done; wait`)
  for (let i = 0; i < PROBES; i++) await say("while they grow", PROBE)
  await Bun.sleep(REST_MS)
  await say("how many run", "wc -l </work/pids; for p in $(cat /work/pids); do kill -0 $p && echo $p; done | wc -l")
  for (let i = 0; i < PROBES; i++) await say("beside them", PROBE)
  await say("kill them", "kill -9 $(cat /work/pids)")
  for (let i = 0; i < 2; i++) await say("afterwards", PROBE)
}
for (const engine of process.argv.slice(2) as Engine[]) {
  const lab = await openLab(engine)
  for (const hogs of [1, 12]) await beside(lab, hogs)
  await lab.crash()
  await lab.close()
}
process.exit(0)
