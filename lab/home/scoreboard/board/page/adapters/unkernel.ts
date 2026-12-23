import { CaseId } from "../../lib/cases.ts"
import { type GuestAdapter, runOne } from "../suite.ts"

interface Subprocess {
  readonly stdin: WritableStream<Uint8Array | string>
  readonly stdout: ReadableStream<Uint8Array>
  readonly stderr: ReadableStream<Uint8Array>
  readonly ended: Promise<{ type: string; code?: number }>
}
interface Kernel {
  exec(file: string, args: string[], opts?: Record<string, unknown>): Promise<{ stdout: string; stderr: string; exitCode: number }>
  spawn(file: string, args: string[], opts: { pty: false }): Promise<Subprocess>
  stats(): Promise<Record<string, unknown>>
  stop(): Promise<void>
}
interface UnkernelModule {
  createKernel(opts: Record<string, unknown>): Promise<Kernel>
  checkSupport(): Promise<{ ok: boolean; problems: string[] }>
}

const DIR = "/tmp/wb"

export function createAdapter(query: URLSearchParams): GuestAdapter {
  const cpus = Number(query.get("cpus") ?? 4)
  const meta: Record<string, unknown> = { requestedCpus: cpus, storage: "guest RAM", shell: "BusyBox ash (Alpine)" }
  let vm: Kernel
  const guest: GuestAdapter = {
    meta,
    async boot() {
      const url = new URL("/unkernel/web.mjs", location.href).href
      const mod = (await import(url)) as UnkernelModule
      const support = await mod.checkSupport()
      meta.support = support
      if (!support.ok) throw new Error(`unkernel checkSupport: ${support.problems.join("; ")}`)
      vm = await mod.createKernel({ distro: new URL("/alpine.erofs", location.href).href, cpus, worker: true })
      const ready = await vm.exec("sh", ["-c", "echo READY"])
      if (ready.stdout.trim() !== "READY") throw new Error(`unkernel echo failed: ${JSON.stringify(ready)}`)
      meta.stats = await vm.stats()
    },
    async prepare() {
      const put = async (url: string, to: string): Promise<void> => {
        const input = new Uint8Array(await (await fetch(url)).arrayBuffer())
        const r = await vm.exec("sh", ["-c", 'cat >"$1"', "sh", to], { input })
        if (r.exitCode !== 0) throw new Error(`put ${to}: ${r.stderr}`)
      }
      await vm.exec("mkdir", ["-p", DIR, "/tmp/apks"])
      // Alpine's own Python, Git and ripgrep packages, which the 4 MB base image leaves out.
      const apks = (await (await fetch("/unkernel-apks/")).json()) as string[]
      for (const url of apks) await put(url, `/tmp/apks/${url.split("/").at(-1)}`)
      const added = await vm.exec("sh", ["-c", "apk add --no-network /tmp/apks/*.apk && rm -r /tmp/apks"], { user: "root" })
      if (added.exitCode !== 0) throw new Error(`apk add: ${added.stdout.slice(-500)} ${added.stderr.slice(-500)}`)
      meta.packages = apks.map((url) => url.split("/").at(-1)).filter((name) => /^(python3|git|ripgrep)-\d/.test(name!))
      for (const rel of ["b.sh", "gen.awk", "bench.py"]) await put(`/inputs/${rel}`, `${DIR}/${rel}`)
      await runOne(guest, CaseId.GEN)
      meta.check = (await runOne(guest, CaseId.CHECK)).result
      meta.env = (await runOne(guest, CaseId.ENV)).result
    },
    async start(caseId, id, onText) {
      const proc = await vm.spawn("sh", [`${DIR}/b.sh`, caseId, String(id)], { pty: false })
      void proc.stderr.cancel()
      void proc.stdin.close().catch(() => {})
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let text = ""
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
        onText(text)
      }
      const end = await proc.ended
      if (end.code !== 0) throw new Error(`sh ended ${JSON.stringify(end)}: ${text.slice(-200)}`)
    },
    dispose: () => vm.stop(),
  }
  return guest
}
