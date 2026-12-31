/// <reference lib="webworker" />
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import {
  workerBuffers,
  type WorkerBuffers,
} from "../../../../kernel/shared-memory/delivery/worker.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { type CoreModules, wordsOf } from "../../core.ts"
import { TableOwner } from "../../../../kernel/core/host/table-owner.ts"
import { type KernelLayout } from "../../../../kernel/tables/memory.ts"
import { CheckedCore } from "../../core/checked.ts"

export interface Start {
  modules: CoreModules
  at: KernelLayout
  owner: number
  part: number
}
export const LET_GO = "let go"

const NAP_MS = 20
const ASLEEP = 0
let local: WorkerBuffers
let letGo: () => void

async function start({ modules, at, owner, part }: Start): Promise<void> {
  const core = new CheckedCore(modules, new TableOwner(wordsOf(modules), at, owner))
  local = workerBuffers(core)
  const errno = await local.request(part)
  if (errno) throw new Error(`no buffer (${errno})`)
  const storage = mappedStorage(core, {
    get: (id) => local.get(id),
    request: (id) => local.request(id),
    leaving: standStill,
  })
  letGo = () => storage.sweep()
  postMessage({ ready: true })
}

/** The part is leaving in the tables, and this is where the Worker would tell the page. */
function standStill(): never {
  const word = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  for (;;) Atomics.wait(word, 0, ASLEEP, NAP_MS)
}

onmessage = ({ data }: MessageEvent<Start | FromPage | typeof LET_GO>) => {
  if (data === LET_GO) return letGo()
  if ("modules" in data)
    return void start(data).catch((error: unknown) => postMessage({ failure: String(error) }))
  local.receive(data)
}
