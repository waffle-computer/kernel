import type { CommitReceipt } from "../types.js"

/** Joins one frozen epoch, never the volume's current epoch. Only called outside both queues. */
type Join = () => Promise<CommitReceipt>

export interface PublicationTurn {
  readonly mayYield: boolean
  complete?: Join
}

/** Unwind the path walk before any mutation. Only the volume's admission check can ask for this. */
export class BusyPublication extends Error {
  constructor(readonly predecessor: Join) {
    super("An earlier commit is still landing")
  }
}

/**
 * The outermost owner (namespace, or volume for a direct call) waits here. Yielding once lets
 * other mutations pass. On re-entry keep both turns through any new predecessor, so a stream of
 * syncs cannot keep winning the volume turn while this request walks its path again.
 */
export async function runPublication<T>(
  apply: (turn: PublicationTurn) => Promise<T>,
  notify?: (receipt: CommitReceipt) => Promise<void>,
): Promise<T> {
  let turn: PublicationTurn = { mayYield: true }
  let result: T
  try {
    result = await apply(turn)
  } catch (error) {
    if (!(error instanceof BusyPublication)) throw error
    await error.predecessor()
    turn = { mayYield: false }
    result = await apply(turn)
  }
  if (turn.complete) {
    const receipt = await turn.complete()
    await notify?.(receipt)
  }
  return result
}
