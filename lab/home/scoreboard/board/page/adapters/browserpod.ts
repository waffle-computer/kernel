import { CaseId } from "../../lib/cases.ts"
import { type GuestAdapter, runOne } from "../suite.ts"

interface PodFile {
  write(bytes: ArrayBuffer): Promise<void>
  close(): Promise<void>
}
interface Pod {
  createCustomTerminal(opts: { onOutput: (bytes: Uint8Array) => void }): Promise<unknown>
  createDirectory(path: string, opts?: { recursive?: boolean }): Promise<void>
  createFile(path: string, mode: string): Promise<PodFile>
  run(file: string, args: string[], opts: Record<string, unknown>): Promise<number>
}
interface BrowserPodModule {
  BrowserPod: {
    createFetchNetwork(opts: { fetch: () => Promise<never> }): Promise<unknown>
    boot(opts: Record<string, unknown>): Promise<Pod>
  }
}

const DIR = "/home/user/bench"

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const version = query.get("version") ?? "5.0.0"
  const meta: Record<string, unknown> = {
    version,
    storage: "pod filesystem, ephemeral (no storageKey)",
    shell: "BusyBox ash",
  }
  const decoder = new TextDecoder()
  let pod: Pod
  let terminal: unknown
  let text = ""
  let listener: ((text: string) => void) | undefined
  const sh = (args: string[]): Promise<number> => pod.run("busybox", ["sh"].concat(args), { terminal, cwd: "/home/user" })
  const guest: GuestAdapter = {
    meta,
    async boot() {
      const url = `https://rt.browserpod.io/${version}/browserpod.js`
      const { BrowserPod } = (await import(url)) as BrowserPodModule
      meta.bootStep = "runtime script loaded"
      const network = await BrowserPod.createFetchNetwork({ fetch: () => Promise.reject(new Error("offline benchmark")) })
      pod = await BrowserPod.boot({ network })
      meta.bootStep = "pod booted"
      terminal = await pod.createCustomTerminal({
        // The bytes are a view on shared memory, which TextDecoder refuses.
        onOutput: (bytes) => {
          text += decoder.decode(bytes.slice(), { stream: true })
          listener?.(text)
        },
      })
      meta.bootStep = "terminal made, running the first command"
      const code = await sh(["-c", "echo READY"])
      if (code !== 0 || !text.includes("READY")) throw new Error(`BrowserPod echo failed: ${code} ${text}`)
    },
    async prepare() {
      await pod.createDirectory(DIR, { recursive: true })
      for (const rel of ["b.sh", "gen.awk", "bench.py"]) {
        const file = await pod.createFile(`${DIR}/${rel}`, "binary")
        await file.write(await (await fetch(`/inputs/${rel}`)).arrayBuffer())
        await file.close()
      }
      await runOne(guest, CaseId.GEN)
      meta.check = (await runOne(guest, CaseId.CHECK)).result
      // The `env` case (uname, nproc, df) never returns on 5.0.0, so it is left out.
    },
    async start(caseId, id, onText) {
      text = ""
      listener = onText
      const code = await sh([`${DIR}/b.sh`, caseId, String(id)])
      if (code !== 0) throw new Error(`sh ended ${code}: ${text.slice(-300)}`)
    },
  }
  return guest
}
