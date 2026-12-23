/** The released kernel, started as the scoreboard starts it. The second program is fetched beside the first and stored after the echo. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { EXTERNAL, type Guest } from "./guest.ts"
import { measurePage } from "./page.ts"

interface Row { readonly id: string; readonly url: string; readonly prepared: PreparedReceipt }
const DASH = "/usr/bin/dash"
const CLEAR = "/usr/bin/clear"
const ENV = { PATH: "/usr/bin:/bin", HOME: "/home/user", TERM: "xterm-256color", TMPDIR: "/tmp", LC_ALL: "C" }
const decoder = new TextDecoder()
const bytesOf = async (url: string): Promise<Uint8Array> => new Uint8Array(await (await fetch(url)).arrayBuffer())

void measurePage((query): Guest => {
  const storage = query.get("fs") === "memory" ? "memory" : "opfs"
  const meta: Record<string, unknown> = { storage }
  let runtime: Runtime
  let clear: Promise<Uint8Array> | undefined
  const run = async (script: string): Promise<string> => {
    const { stdout, exit } = await runtime.run(DASH, ["-c", script], { env: ENV, deadlineMs: 60_000 })
    if (exit?.kind !== "exited" || exit.code !== 0) throw new Error(`dash ended ${JSON.stringify(exit)}`)
    return decoder.decode(stdout.bytes)
  }
  return {
    meta,
    async boot() {
      const { programs } = (await (await fetch("/waffle/config.json")).json()) as { programs: Row[] }
      runtime = createRuntime({ filesystem: { storage }, preparedReceipts: programs.map(({ prepared }) => prepared), ...(storage === "memory" ? { filesystemBudget: { tmpfsBytes: 256 * 1024 * 1024 } } : {}) })
      const warm = Boolean(await runtime.filesystem.stat(CLEAR))
      meta.warm = warm
      if (!warm) {
        const urlOf = (id: string): string => programs.find((program) => program.id === id)!.url
        const dash = bytesOf(urlOf("dash"))
        clear = bytesOf(urlOf("clear"))
        const [bytes] = await Promise.all([dash, runtime.filesystem.mkdirp("/usr/bin")])
        await runtime.filesystem.writeFile(DASH, bytes, { mode: 0o755 })
      }
      const out = await run("echo READY")
      if (out !== "READY\n") throw new Error(`dash printed ${JSON.stringify(out)}`)
    },
    async external() {
      if (clear) await runtime.filesystem.writeFile(CLEAR, await clear, { mode: 0o755 })
      clear = undefined
      return run(EXTERNAL)
    },
  }
})
