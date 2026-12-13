import { directoryGroups, type directoryJob } from "../../../proc/directory.js"
import type { ProcessExit } from "../../../proc/types.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"

type Job = ReturnType<typeof directoryJob>

export interface Leader {
  readonly job: number
  state: Job | ProcessExit
}

// A terminal can lend the same root to several commands. Only the page holds these waiters.
const leaderWaiters = new WeakMap<WorkerProcessTransport, Set<CommandLeaderWaiter>>()

export function hasCommandLeaderWaiter(root: WorkerProcessTransport): boolean {
  return leaderWaiters.has(root)
}

export function commandJobCollected(root: WorkerProcessTransport, group: Job, exit: ProcessExit) {
  if (group.ownerPid !== root.pid) return
  const waiters = leaderWaiters.get(root)
  if (!waiters) return
  for (const waiter of waiters) waiter.collect(group, exit)
}

export class CommandLeaderWaiter {
  private leader?: Leader
  private readonly early = new Map<number, Leader>()

  constructor(private readonly root: WorkerProcessTransport) {
    let waiters = leaderWaiters.get(root)
    if (!waiters) leaderWaiters.set(root, (waiters = new Set()))
    waiters.add(this)
  }

  collect(group: Job, exit: ProcessExit): void {
    if (this.leader) {
      if (this.leader.job === group.id) this.leader.state = exit
      return
    }
    // Collection can run before the spawn reply supplies our pid.
    this.early.set(group.leaderPid, { job: group.id, state: exit })
  }

  bind(pid: number): Leader {
    const collected = this.early.get(pid)
    this.early.clear()
    this.leader = collected ?? this.publishedLeader(pid)
    return this.leader
  }

  private publishedLeader(pid: number): Leader {
    // The leader's process row can already be gone while its job still has members.
    for (const group of directoryGroups(this.root.directory)) {
      if (group.ownerPid === this.root.pid && group.leaderPid === pid)
        return { job: group.id, state: group }
    }
    throw new Error("Command leader was not published")
  }

  release(): void {
    const waiters = leaderWaiters.get(this.root)
    waiters?.delete(this)
    if (!waiters?.size) leaderWaiters.delete(this.root)
  }
}
