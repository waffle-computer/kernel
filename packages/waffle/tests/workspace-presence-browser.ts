import { SharedFilesystem } from "../browser/shared-fs.js"
import {
  joinWorkspace,
  PresenceRole,
  workspaces,
  type PresenceStartup,
  type PresenceState,
  type WorkspacePresence,
} from "../workspaces.js"

/** One page's view of its presence, as the runner reads it. */
export interface PresenceSnapshot {
  readonly state: PresenceState
  /** Runtimes this page started, in order. */
  readonly starts: number
  /** State changes this page heard since it joined. */
  readonly changes: number
  /** Whether the current leader lease has ended. */
  readonly leaseEnded: boolean
}

export interface PresencePageApi {
  /** Create a workspace here and return its id. */
  create(name: string): Promise<string>
  /** Join the workspace; the page starts a persistent filesystem on it when it leads. */
  join(id: string): void
  /**
   * Resolves once this page settles in `role`, or rejects after `timeoutMs`: a leader once its
   * runtime is ready, a follower once its leader's runtime is (it waits on nothing).
   */
  waitForSettled(role: PresenceRole, timeoutMs: number): Promise<PresenceSnapshot>
  snapshot(): PresenceSnapshot
  /** Write a file durably through the runtime this page leads. */
  write(path: string, text: string): Promise<void>
  /** Read a file through the runtime this page leads. */
  read(path: string): Promise<string>
}

let joined = ""
let presence: WorkspacePresence | undefined
const started: SharedFilesystem[] = []
let changes = 0
let runtimeReady = false

async function start({ signal, onStartupStage }: PresenceStartup): Promise<SharedFilesystem> {
  const filesystem = new SharedFilesystem(
    {
      mounts: [{ at: "/", type: "diskfs", workspace: joined }],
      worker: "/fs-worker.js",
      workspaceOwnership: { onBusy: "wait", signal },
    },
    onStartupStage,
  )
  started.push(filesystem)
  runtimeReady = false
  try {
    await filesystem.ready()
    runtimeReady = true
  } catch (error) {
    await filesystem.dispose().catch(() => {})
    throw error
  }
  return filesystem
}

function current(): WorkspacePresence {
  if (!presence) throw new Error("This page has not joined a workspace")
  return presence
}

function settled(role: PresenceRole): boolean {
  const { state } = current()
  if (state.role !== role) return false
  if (role === PresenceRole.Leader) return runtimeReady
  return state.wait === undefined
}

function leading(): SharedFilesystem {
  const filesystem = started.at(-1)
  if (!filesystem || current().state.role !== PresenceRole.Leader)
    throw new Error("This page is not leading")
  return filesystem
}

const pageApi: PresencePageApi = {
  async create(name) {
    return (await workspaces.create({ name })).id
  },

  join(id) {
    joined = id
    presence = joinWorkspace(id, { start })
    presence.onChange = () => {
      changes++
    }
  },

  async waitForSettled(role, timeoutMs) {
    const deadline = performance.now() + timeoutMs
    while (!settled(role)) {
      if (performance.now() > deadline)
        throw new Error(`Waited for ${role}, still ${JSON.stringify(current().state)}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return pageApi.snapshot()
  },

  snapshot() {
    const own = current()
    return {
      state: own.state,
      starts: started.length,
      changes,
      leaseEnded: own.lease?.signal.aborted ?? true,
    }
  },

  async write(path, text) {
    await leading().writeFileDurable(path, new TextEncoder().encode(text))
  },

  async read(path) {
    const bytes = await leading().readFile(path)
    if (!bytes) throw new Error(`${path} is missing`)
    return new TextDecoder().decode(bytes)
  },
}

;(
  globalThis as unknown as { __waffleWorkspacePresence: PresencePageApi }
).__waffleWorkspacePresence = pageApi
