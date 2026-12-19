import { engineCollectionRequest } from "../memory/collection-prompt.js"

/** A hang cap only. */
const HANG_CAP_MS = 60_000
const RETRY_MS = 20
const MEMORIES = 20

/** Makes shared memories that nothing holds once this returns. */
function dropMemories(registry: FinalizationRegistry<number>): void {
  for (let index = 0; index < MEMORIES; index++) {
    registry.register(new WebAssembly.Memory({ initial: 17, maximum: 512, shared: true }), index)
  }
}

/**
 * @browserEntry The ledger relies on Chromium refusing this request and collecting dropped
 * memories for it. An idle Chromium page collects none of them for longer than the cap.
 */
export async function collectionRequestCase(engine: string) {
  const request = engineCollectionRequest()
  if (engine !== "chromium") {
    if (request) throw new Error(`${engine} must not be asked to collect`)
    return { engine, requested: false }
  }
  if (!request) throw new Error("Chromium has no collection request")
  let collected = 0
  const registry = new FinalizationRegistry<number>(() => collected++)
  dropMemories(registry)
  await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  if (!request()) throw new Error("Chromium granted a request it must always refuse")
  const giveUp = performance.now() + HANG_CAP_MS
  while (collected < MEMORIES && performance.now() < giveUp) {
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
  if (collected < MEMORIES)
    throw new Error(`Chromium collected ${collected} of ${MEMORIES} dropped memories`)
  return { engine, requested: true, collected }
}
