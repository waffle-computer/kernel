import type { StorageParkPolicy } from "../../../vfs/ownership/page-lifecycle.js"
import {
  PagePresence,
  PresenceRole,
  type LeaderLease,
  type PresenceStartup,
  type PresenceState,
} from "../../../vfs/ownership/presence.js"
import type { JsonValue } from "../../../vfs/public/types.js"
import { RuntimeStartupStage } from "../../../vfs/shared/startup-stage.js"
import { WORKSPACE, type KernelThread } from "./light-protocol.js"
import { LightRuntime } from "./light-runtime.js"
import { observedHost, type HostWatch } from "./observed-host.js"

/** What the simulation hears of a page, each at the moment the page itself does. */
export interface PageWatch extends HostWatch {
  /** The page takes part in presence from now on, as `id`. */
  joined(id: string): void
  changed(state: PresenceState): void
  /** Presence asks the app to start its runtime, in a page that is shown or hidden. */
  starts(isShown: boolean): void
  /** The page's runtime told it that it has the workspace. */
  owns(): void
}

export interface PageSetup {
  readonly name: string
  readonly revision: number
  readonly park: StorageParkPolicy
  readonly startKernel: () => KernelThread
  readonly watch: PageWatch
}

let presence: PagePresence | undefined
let lastId = 0

async function start(setup: PageSetup, startup: PresenceStartup): Promise<LightRuntime> {
  setup.watch.starts(document.visibilityState === "visible")
  const runtime = new LightRuntime(setup.startKernel(), setup.park)
  try {
    await runtime.open({
      signal: startup.signal,
      onStartupStage: (stage) => {
        if (stage === RuntimeStartupStage.LockAcquired) setup.watch.owns()
        startup.onStartupStage(stage)
      },
    })
  } catch (error) {
    await runtime.dispose()
    throw error
  }
  return runtime
}

/** What a leading page shows its followers: who leads, and in which of its tenures. */
export interface SharedState {
  readonly leader: string
  readonly tenure: number
}

let tenure = 0
let served: LeaderLease | undefined

function serve(leader: string, lease: LeaderLease | undefined): void {
  if (!lease || lease === served) return
  served = lease
  tenure += 1
  lease.serve(() => ({}))
  lease.publish({ leader, tenure } satisfies SharedState as unknown as JsonValue)
}

/** Take part in the workspace's presence, as an app does when it opens. */
export function join(setup: PageSetup): void {
  if (presence && presence.state.role !== PresenceRole.Ended) return
  const { name, watch } = setup
  const newId = () => {
    lastId += 1
    return `${name}.${lastId}`
  }
  const id = `${name}.${lastId + 1}`
  watch.joined(id)
  const host = observedHost(WORKSPACE, setup.revision, newId, watch)
  const joined = new PagePresence(WORKSPACE, { start: (startup) => start(setup, startup) }, host)
  presence = joined
  joined.onChange = (state) => {
    if (state.role === PresenceRole.Leader) serve(id, joined.lease)
    watch.changed(state)
  }
  // It may have ended before anyone could listen.
  watch.changed(joined.state)
}

export async function leave(): Promise<void> {
  await presence?.leave()
}

/** What this page sees of the leader it follows. */
export function seen(): SharedState | undefined {
  return presence?.view?.state as SharedState | undefined
}
