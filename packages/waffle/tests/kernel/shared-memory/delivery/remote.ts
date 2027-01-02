/// <reference lib="webworker" />
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import {
  workerBuffers,
  type WorkerBuffers,
} from "../../../../kernel/shared-memory/delivery/worker.ts"
import { Busy, MappingCalls } from "../../../../kernel/shared-memory/calls.ts"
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

let local: WorkerBuffers
async function start({ modules, at, owner, part }: Start): Promise<void> {
  const core = new CheckedCore(modules, new TableOwner(wordsOf(modules), at, owner))
  local = workerBuffers(core)
  const errno = await local.request(part)
  if (errno) throw new Error(`no buffer (${errno})`)
  const buffer = local.get(part)
  if (!buffer) throw new Error("no local wrapper")
  if (await workerBuffers(core).request(part)) throw new Error("second request failed")
  if (buffer !== workerBuffers(core).get(part)) throw new Error("wrapper changed")
  const calls = new MappingCalls(core)
  const busy = (action: Busy) => calls.call("mapping_busy", core.caller(0), part, action)
  if (busy(Busy.Take)) throw new Error("cannot hold the buffer")
  let released: number
  try {
    new Uint8Array(buffer)[0] = 137
  } finally {
    released = busy(Busy.Release)
  }
  if (released !== 0) throw new Error("cannot release the buffer")
  postMessage({ written: buffer.byteLength })
}

onmessage = ({ data }: MessageEvent<Start | FromPage>) => {
  if ("modules" in data)
    return void start(data).catch((error: unknown) => postMessage({ failure: String(error) }))
  local.receive(data)
  if ("forgetPart" in data) postMessage({ forgotten: !local.get(data.forgetPart) })
}
