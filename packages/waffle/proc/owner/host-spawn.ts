import type { OwnerSpawnTicket } from "../abi.js"
import { atomicsLoad, atomicsWaitAsync } from "../intrinsics.ts"
import { spawnError } from "../start-failure.js"
import { waitTaskTurn } from "../supervisor/task-turn.js"
import { ProcessErrno, ProcessError, type SpawnRequest } from "../types.js"
import {
  wakeWorkerProcess,
  type DescribedSpawn,
  type WorkerProcessClient,
} from "../worker-client.js"

function cancelled(): ProcessError {
  return new ProcessError(ProcessErrno.CANCELED, "spawn cancelled")
}

/**
 * Spawn from a caller that must not block, such as a command root on the page: the host side of
 * the owner's spawn ingress. The request and its descriptors are read now. Spawns over one owner
 * lane publish one at a time, in call order, after the lane's earlier turns. An abort before the
 * turn settles without publishing; an abort after it cancels the ticket unless the owner already
 * answered. `onAnswer` gets the pid as soon as the page can read it: when the wait resumes, or
 * inside an abort that comes first, since the child can already run by then.
 */
export function publishHostSpawn(
  client: WorkerProcessClient,
  parentPid: number,
  request: SpawnRequest,
  signal?: AbortSignal,
  onAnswer?: (pid: number) => void,
): Promise<number> {
  if (signal?.aborted) return Promise.reject(cancelled())
  let spawn: DescribedSpawn
  try {
    spawn = client.prepareSpawn(parentPid, request)
  } catch (error) {
    return Promise.reject(spawnError(error))
  }
  return queueOnLane(client, spawn, signal, onAnswer)
}

function queueOnLane(
  client: WorkerProcessClient,
  spawn: DescribedSpawn,
  signal: AbortSignal | undefined,
  onAnswer: ((pid: number) => void) | undefined,
): Promise<number> {
  let started = false
  const settled = Promise.withResolvers<number>()
  const onQueuedAbort = () => {
    if (!started) settled.reject(cancelled())
  }
  signal?.addEventListener("abort", onQueuedAbort, { once: true })
  const turn = spawn.turns.tail.then(() => {
    started = true
    signal?.removeEventListener("abort", onQueuedAbort)
    return publishOnTurn(client, spawn, signal, onAnswer)
  })
  spawn.turns.tail = turn.catch(() => {})
  void turn.then(settled.resolve, settled.reject)
  return settled.promise
}

function publishOnTurn(
  client: WorkerProcessClient,
  spawn: DescribedSpawn,
  signal: AbortSignal | undefined,
  onAnswer: ((pid: number) => void) | undefined,
): Promise<number> {
  if (signal?.aborted) return Promise.reject(cancelled())
  let ticket: OwnerSpawnTicket
  try {
    ticket = client.publishSpawn(spawn)
  } catch (error) {
    return Promise.reject(spawnError(error))
  }
  return awaitTicket(client, reportAnswer(ticket, onAnswer), signal)
}

/** `ticket`, whose first successful poll also calls `onAnswer`. */
function reportAnswer(
  ticket: OwnerSpawnTicket,
  onAnswer: ((pid: number) => void) | undefined,
): OwnerSpawnTicket {
  let reported = false
  return {
    poll() {
      const pid = ticket.poll()
      if (pid === undefined || reported) return pid
      onAnswer?.(pid)
      reported = true
      return pid
    },
    cancel: () => ticket.cancel(),
  }
}

/** The pid once the owner answers; undefined while it is pending. */
function pollTicket(
  client: WorkerProcessClient,
  ticket: OwnerSpawnTicket,
  signal: AbortSignal | undefined,
): number | undefined {
  const result = ticket.poll()
  if (result !== undefined) return result
  client.checkAlive()
  if (signal?.aborted && ticket.cancel()) throw cancelled()
  return undefined
}

async function awaitTicket(
  client: WorkerProcessClient,
  ticket: OwnerSpawnTicket,
  signal: AbortSignal | undefined,
): Promise<number> {
  const onAbort = () => {
    try {
      ticket.poll()
    } catch {
      // The wait polls again and rejects with this error.
    }
    wakeWorkerProcess(client.options.transport)
  }
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    for (;;) {
      const sequence = atomicsLoad(client.wake, 0)
      const result = pollTicket(client, ticket, signal)
      if (result !== undefined) return result
      await waitTaskTurn(atomicsWaitAsync(client.wake, 0, sequence))
    }
  } catch (error) {
    ticket.cancel()
    throw spawnError(error)
  } finally {
    signal?.removeEventListener("abort", onAbort)
  }
}
