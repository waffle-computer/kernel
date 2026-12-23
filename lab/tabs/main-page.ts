/** The same operations as `page.ts` on today's runtime, to time its handover in the same way. */
import { createRuntime, type PreparedReceipt, type Runtime } from "@waffle-os/runtime"
import { joinWorkspace, PresenceRole, type PresenceStartup, type WorkspacePresence } from "@waffle-os/runtime/workspaces"
import { TabState, type Times } from "./tab.ts"

interface ProgramRow {
  readonly id: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly url: string
  readonly prepared?: PreparedReceipt
}
const DASH = "/usr/bin/dash"
const ENV = { PATH: "/usr/bin:/bin", HOME: "/work", TMPDIR: "/tmp", LC_ALL: "C" }
const LIMIT_MS = 60_000
const decoder = new TextDecoder()
const times: Times = {}
let presence: WorkspacePresence | undefined
let runtime: Runtime | undefined
const waiting = new Set<() => void>()
function tellWaiting(): void {
  for (const tell of waiting) tell()
  waiting.clear()
}

async function bytesOf(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}
async function install(rt: Runtime, programs: readonly ProgramRow[]): Promise<void> {
  if (await rt.filesystem.stat(DASH)) return
  for (const dir of ["/usr/bin", "/bin", "/tmp", "/work"]) await rt.filesystem.mkdirp(dir)
  for (const { url, path, aliases } of programs) {
    const bytes = await bytesOf(url)
    for (const place of new Set([path].concat(aliases))) await rt.filesystem.writeFile(place, bytes, { mode: 0o755 })
  }
}
async function start(name: string, { signal, onStartupStage }: PresenceStartup): Promise<Runtime> {
  times.open = Date.now()
  const programs = (await (await fetch("/main/programs.json")).json()) as ProgramRow[]
  const rt = createRuntime({
    filesystem: { storage: "opfs", name },
    workspaceOwnership: { onBusy: "wait", signal },
    preparedReceipts: programs.flatMap(({ prepared }) => prepared ?? []),
    onStartupStage,
  })
  try {
    await rt.filesystem.ready()
  } catch (error) {
    await rt.dispose()
    throw error
  }
  times.mounted = Date.now()
  await install(rt, programs)
  runtime = rt
  // Presence has said "leader" already, when the runtime got the storage.
  tellWaiting()
  return rt
}
const roleOf = (): string => {
  const role = presence!.state.role
  if (role === PresenceRole.Leader && runtime) return TabState.LEADING
  return role === PresenceRole.Follower ? TabState.FOLLOWING : role
}
async function until(...states: readonly string[]): Promise<string> {
  while (!states.includes(roleOf())) {
    if (presence!.state.role === PresenceRole.Ended) throw presence!.state.error ?? new Error("presence ended")
    await new Promise<void>((resolve) => waiting.add(resolve))
  }
  return roleOf()
}

const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async open(name: string) {
    presence = joinWorkspace(name, { start: (startup) => start(name, startup) })
    presence.onChange = tellWaiting
    return { state: await until(TabState.LEADING, TabState.FOLLOWING) }
  },
  until: async (...states: string[]) => until(...states),
  times: async () => times,
  state: async () => ({ state: roleOf(), story: [], id: "" }),
  async sh(script: string) {
    const { exit, stdout, stderr } = await runtime!.run(DASH, ["-c", script], { cwd: "/work", env: ENV, deadlineMs: LIMIT_MS })
    return { out: decoder.decode(stdout.bytes), err: decoder.decode(stderr.bytes), status: exit?.kind === "exited" ? exit.code : -1 }
  },
  async begin(script: string) {
    void runtime!.run(DASH, ["-c", script], { cwd: "/work", env: ENV, deadlineMs: LIMIT_MS }).catch(() => undefined)
  },
}
Object.assign(globalThis, { tabs: (op: string, ...args: unknown[]): Promise<unknown> => ops[op]!(...(args as never[])) })
