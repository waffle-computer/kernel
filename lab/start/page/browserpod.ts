/** BrowserPod, started as the scoreboard starts it. Its runtime and disk come from its own host. */
import { EXTERNAL, type Guest } from "./guest.ts"
import { measurePage } from "./page.ts"

interface Pod {
  createCustomTerminal(opts: { onOutput: (bytes: Uint8Array) => void }): Promise<unknown>
  run(file: string, args: string[], opts: Record<string, unknown>): Promise<number>
}
interface Module { readonly BrowserPod: { createFetchNetwork(opts: { fetch: () => Promise<never> }): Promise<unknown>; boot(opts: Record<string, unknown>): Promise<Pod> } }

void measurePage((): Guest => {
  const decoder = new TextDecoder()
  let text = ""
  let sh!: (script: string) => Promise<string>
  return {
    meta: { version: "5.0.0" },
    async boot() {
      const url = "https://rt.browserpod.io/5.0.0/browserpod.js"
      const { BrowserPod } = (await import(url)) as Module
      const network = await BrowserPod.createFetchNetwork({ fetch: () => Promise.reject(new Error("offline benchmark")) })
      const pod = await BrowserPod.boot({ network })
      const terminal = await pod.createCustomTerminal({ onOutput: (bytes) => void (text += decoder.decode(bytes.slice(), { stream: true })) })
      sh = async (script) => {
        text = ""
        const code = await pod.run("busybox", ["sh", "-c", script], { terminal, cwd: "/home/user", env: ["TERM=xterm"] })
        if (code !== 0) throw new Error(`sh ended ${code}: ${text}`)
        return text
      }
      const out = await sh("echo READY")
      if (!out.includes("READY")) throw new Error(`sh printed ${JSON.stringify(out)}`)
    },
    external: () => sh(EXTERNAL),
  }
})
