/** A page of main with the calls of the prototype's page, so that the same cases and measurements run on both. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { ENV, type Place, runCases } from "../cases.ts"
import { commands, frames, type KeyPlan, keys } from "../measures.ts"
import { type Glass, Talk } from "../talk.ts"

export interface MainProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly prepared: PreparedReceipt
}
const DASH = "/usr/bin/dash"
const decoder = new TextDecoder()
let runtime: Runtime

async function bytesOf(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}
class MainGlass implements Glass {
  private left: Uint8Array[] = []
  private isWaiting = false
  constructor(private readonly terminal: ReturnType<Runtime["openTerminal"]>) {}
  type(bytes: Uint8Array): void {
    this.left.push(bytes)
    if (!this.isWaiting) void this.send()
  }
  private async send(): Promise<void> {
    this.isWaiting = true
    while (this.left.length > 0) {
      const bytes = this.left[0]!
      const count = this.terminal.write(bytes)
      if (count === bytes.length) this.left.shift()
      else {
        this.left[0] = bytes.subarray(count)
        await this.terminal.writable()
      }
    }
    this.isWaiting = false
  }
  resize(rows: number, columns: number): void {
    this.terminal.resize(columns, rows)
  }
  close(): void {
    this.terminal.close()
  }
}
async function draw(output: ReadableStream<Uint8Array>, on: (bytes: Uint8Array) => void): Promise<void> {
  const reader = output.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    on(value)
  }
}
const place: Place = {
  async open(argv, env = ENV) {
    const terminal = runtime.openTerminal({ cols: 80, rows: 24 })
    const command = runtime.spawn(argv[0]!, argv.slice(1), { terminal, env, cwd: "/work" })
    const talk = new Talk()
    talk.screen = new MainGlass(terminal)
    void draw(terminal.output, talk.onOutput).catch(() => {})
    const ended = command.result.then(({ exit }) => (exit?.kind === "exited" ? { code: exit.code, signal: 0 } : { code: 0, signal: 1 }))
    ended.catch(() => {})
    return { talk, ended, close: () => terminal.close() }
  },
  async sh(script) {
    const { stdout, stderr } = await runtime.run(DASH, ["-c", script], { env: ENV, cwd: "/work", deadlineMs: 120_000 })
    return decoder.decode(stdout.bytes) + decoder.decode(stderr.bytes)
  },
  async watch(path, { recursive = false, onBatch }) {
    const watch = runtime.filesystem.watch(path, { recursive, onBatch })
    // It does not say from when on it hears.
    await new Promise((resolve) => setTimeout(resolve, 100))
    return async () => watch.close()
  },
}
const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot() {
    const programs = (await (await fetch("/main.json")).json()) as MainProgram[]
    const started = performance.now()
    runtime = createRuntime({ filesystem: { storage: "memory" }, filesystemBudget: { tmpfsBytes: 256 * 1024 * 1024 }, preparedReceipts: programs.map(({ prepared }) => prepared) })
    for (const dir of ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]) await runtime.filesystem.mkdirp(dir)
    for (const { id, path, aliases } of programs) {
      const bytes = await bytesOf(`/main/${id}.wasm`)
      for (const each of [path].concat(aliases, id === "dash" ? ["/bin/sh"] : [])) await runtime.filesystem.writeFile(each, bytes, { mode: 0o755 })
    }
    // The first fork of a page loads and derives what later ones find.
    for (let i = 0; i < 3; i++) await place.sh("echo | cat; /usr/bin/term size 0")
    return performance.now() - started
  },
  cases: (wanted: readonly string[] = []) => runCases(place, wanted),
  audits: async () => [],
  keys: (plan: KeyPlan) => keys(place, plan),
  frames,
  commands: (argv: readonly string[], line: string, count: number) => commands(place, argv, line, count),
  script: (script: string) => place.sh(script),
  /** The page hears of all changes below `path` from here on. */
  async watch(path: string) {
    await place.watch(path, { recursive: true, onBatch: () => {} })
  },
  async stop() {
    await runtime.dispose()
  },
}
Object.assign(globalThis, { lab: (op: string, ...args: never[]) => ops[op]!(...args) })
