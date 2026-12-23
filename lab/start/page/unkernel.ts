/** unkernel, started as the scoreboard starts it. */
import { EXTERNAL, type Guest } from "./guest.ts"
import { measurePage } from "./page.ts"

interface Kernel { exec(file: string, args: string[], opts?: Record<string, unknown>): Promise<{ stdout: string; stderr: string; exitCode: number }> }
interface Unkernel { createKernel(opts: Record<string, unknown>): Promise<Kernel>; checkSupport(): Promise<{ ok: boolean; problems: string[] }> }

void measurePage((): Guest => {
  let kernel: Kernel
  const sh = async (script: string): Promise<string> => (await kernel.exec("sh", ["-c", script], { env: { TERM: "xterm" } })).stdout
  return {
    meta: {},
    async boot() {
      const { createKernel, checkSupport } = (await import(new URL("/unkernel/web.mjs", location.href).href)) as Unkernel
      const { ok, problems } = await checkSupport()
      if (!ok) throw new Error(problems.join("; "))
      kernel = await createKernel({ distro: new URL("/alpine.erofs", location.href).href, cpus: 4, worker: true })
      const out = await sh("echo READY")
      if (out.trim() !== "READY") throw new Error(`sh printed ${JSON.stringify(out)}`)
    },
    external: () => sh(EXTERNAL),
  }
})
