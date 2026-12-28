/** Only readers with a gap pay for a capture. They share the work, never the result of an earlier request. */
import { ownBytes } from "../../../../../core/own-bytes.ts"
import type { TerminalCheckpoint, TerminalCheckpointProvider } from "../../../types/tabs.ts"
import type { Shared } from "./shared.ts"

const STALE = Symbol("checkpoint before retained output")
const MAX_STATE_BYTES = 16 * 1024 * 1024
type Answer = (checkpoint: TerminalCheckpoint | undefined) => void
interface Attempt {
  readonly abort: AbortController
  readonly readers: Set<Answer>
  stop?: () => void
}
const pending = new WeakMap<Shared, Attempt>()

export function capture(
  shared: Shared,
  provider: TerminalCheckpointProvider,
  answer: Answer,
): () => void {
  let attempt = pending.get(shared)
  if (!attempt) {
    attempt = { abort: new AbortController(), readers: new Set<Answer>() }
    pending.set(shared, attempt)
    void run(shared, provider, attempt)
  }
  attempt.readers.add(answer)
  return () => {
    if (!attempt.readers.delete(answer) || attempt.readers.size) return
    pending.delete(shared)
    attempt.stop?.()
    attempt.abort.abort()
  }
}

async function run(
  shared: Shared,
  provider: TerminalCheckpointProvider,
  attempt: Attempt,
): Promise<void> {
  // Register the readers before calling app code, which can itself revoke a grant.
  await Promise.resolve()
  const { signal } = attempt.abort
  if (signal.aborted) return
  let result: TerminalCheckpoint | undefined
  try {
    const first = await take(shared, provider, attempt)
    const last = first === STALE && !signal.aborted ? await take(shared, provider, attempt) : first
    if (last !== STALE) result = last
  } catch {
    // The app could not capture its screen. Readers still get the cut.
  }
  if (signal.aborted) return
  pending.delete(shared)
  for (const answer of attempt.readers) answer(result)
  attempt.readers.clear()
}

async function take(
  shared: Shared,
  provider: TerminalCheckpointProvider,
  attempt: Attempt,
): Promise<TerminalCheckpoint | typeof STALE | undefined> {
  const { signal } = attempt.abort
  // The provider may ignore abort forever. Settle our wait independently so its promise
  // cannot keep the continuation (and the share) alive. Each try gets a fresh stop promise.
  const { promise, resolve } = Promise.withResolvers<void>()
  attempt.stop = resolve
  const value = await Promise.race([
    promise,
    provider.capture({ signal, maxBytes: MAX_STATE_BYTES }),
  ])
  if (signal.aborted || !value) return
  const { at, generation, cols, rows, state } = value
  if (!(state instanceof Uint8Array) || !state.length || state.length > MAX_STATE_BYTES) return
  if (!Number.isSafeInteger(at) || at < 0 || at > shared.kept.end) return
  if (!shared.kept.has(at)) return STALE
  // Copy just the supplied bytes. A view into a larger buffer would send the entire buffer.
  return { at, generation, cols, rows, state: ownBytes(state) }
}
