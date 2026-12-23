/** A page of main with the calls of the prototype's page, so that the same cases and measurements run on both. */
import { createRuntime, type PreparedReceipt, type ProcessService, type Runtime } from "@waffle-os/runtime"
import { programLauncher } from "@waffle-os/runtime/programs/preview1"
import type { NetConnect } from "../../../packages/waffle/browser/net/outbound.ts"
import { createRelayConnect } from "../../../packages/waffle-relay/src/tcp-client.ts"
import { type Place, runCases } from "../cases.ts"
import { ENV } from "../env.ts"
import { byName } from "../far.ts"
import { commands, frames, hold, type KeyPlan, keys, release } from "../measures.ts"
import type { Limits, Ran } from "../remote/page.ts"
import { type Glass, Talk } from "../talk.ts"

export interface MainProgram {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly prepared: PreparedReceipt
}
const DASH = "/usr/bin/dash"
/** For all files, in bytes. */
const USUAL_ROOM = 256 * 1024 * 1024
/** Longer than any script should take. */
const LONGEST_MS = 600_000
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
  outside: () => Promise.reject(new Error("only in the prototype")),
}
const OUTSIDE = "/usr/bin/outside"
const programs: MainProgram[] = []
/** The way out of the program that starts next. Each relay is asked by a client of its own. */
let leaving: NetConnect | undefined
const ways = new Map<string, NetConnect>()
/** Has the connections of one program leave through a relay, as main does it for whoever launches a program. */
async function relayed(endpoint: string, token: string): Promise<void> {
  const isFirst = !leaving
  leaving = ways.get(endpoint) ?? byName(createRelayConnect({ endpoint, getToken: () => token, carriers: ["websocket"] }).connect)
  ways.set(endpoint, leaving)
  if (!isFirst) return
  const source = await bytesOf("/main/outside.wasm")
  const { prepared } = programs.find(({ path }) => path === OUTSIDE)!
  runtime.registerAdapter("relayed", (context, service) =>
    service.launchWorker(context, {
      worker: new URL("/preview1-worker.js", location.href).href,
      networkEgress: { connect: leaving! },
      request: { module: context.module, args: context.request.argv, env: context.request.env, interruptible: context.interruptible },
    }))
  runtime.registerProgram(OUTSIDE, { adapter: "relayed", source: source as Uint8Array<ArrayBuffer>, prepared })
}
const BASH = "/usr/bin/bash"
/** From here on what `bash` starts can reach what this relay reaches. */
async function reach({ endpoint, token }: { endpoint: string; token: string }): Promise<void> {
  const { connect, resolve } = createRelayConnect({ endpoint, getToken: () => token, carriers: ["websocket"] })
  const source = await bytesOf("/main/bash.wasm")
  const { prepared } = programs.find(({ path }) => path === BASH)!
  // Main's own way to start a program, because a program that is started in another way may not fork.
  const usual = programLauncher(runtime)
  runtime.registerAdapter("reaching", (context, service) => usual(context, { launchWorker: (to, options) => service.launchWorker(to, { ...options, networkEgress: { connect, resolve } }) } as ProcessService))
  runtime.registerProgram(BASH, { adapter: "reaching", source: source as Uint8Array<ArrayBuffer>, prepared })
}
/** The same as in `remote/page.ts`. */
async function run(script: string, { withinMs = LONGEST_MS }: Limits = {}): Promise<Ran> {
  const from = performance.now()
  const { talk, ended, close } = await place.open([BASH, "-c", `${script}\necho; echo over`])
  try {
    await Promise.all([talk.see("\nover\r\n", withinMs), ended])
    return { text: talk.text.slice(0, talk.text.lastIndexOf("over")).replaceAll("\r\n", "\n").trimEnd(), ms: performance.now() - from, threaded: 0, others: 0 }
  } finally {
    close()
  }
}
const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  reach,
  run,
  async boot({ volume, room = USUAL_ROOM, warm = "echo | cat; /usr/bin/term size 0" }: { volume?: string; room?: number; warm?: string } = {}) {
    programs.push(...((await (await fetch("/main.json")).json()) as MainProgram[]))
    const started = performance.now()
    runtime = createRuntime({ ...(volume ? { filesystem: { storage: "opfs", name: volume } } : { filesystem: { storage: "memory" }, filesystemBudget: { tmpfsBytes: room } }), preparedReceipts: programs.map(({ prepared }) => prepared) })
    for (const dir of ["/bin", "/usr/bin", "/tmp", "/home/user", "/work"]) await runtime.filesystem.mkdirp(dir)
    for (const { id, path, aliases } of programs) {
      const bytes = await bytesOf(`/main/${id}.wasm`)
      for (const each of [path].concat(aliases, id === "dash" ? ["/bin/sh"] : [])) await runtime.filesystem.writeFile(each, bytes, { mode: 0o755 })
    }
    // The first fork of a page loads and derives what later ones find.
    for (let i = 0; i < 3; i++) await place.sh(warm)
    return performance.now() - started
  },
  cases: (wanted: readonly string[] = []) => runCases(place, wanted),
  audits: async () => [],
  keys: (plan: KeyPlan) => keys(place, plan),
  frames,
  async through({ endpoint, token }: { endpoint: string; token: string }, words: readonly string[]): Promise<string> {
    await relayed(endpoint, token)
    const { talk, ended } = await place.open([OUTSIDE, ...words])
    const { code, signal } = await ended
    await new Promise((resolve) => setTimeout(resolve, 300))
    return talk.text || `nothing, code ${code}, signal ${signal}`
  },
  commands: (argv: readonly string[], line: string, count: number) => commands(place, argv, line, count),
  script: (script: string) => place.sh(script),
  hold: (count: number, bytes: number) => hold(place, count, bytes),
  release,
  /** The page hears of all changes below `path` from here on. */
  async watch(path: string) {
    await place.watch(path, { recursive: true, onBatch: () => {} })
  },
  async stop() {
    await runtime.dispose()
  },
}
Object.assign(globalThis, { lab: (op: string, ...args: never[]) => ops[op]!(...args) })
