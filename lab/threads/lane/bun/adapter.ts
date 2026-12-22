/**
 * What today's Bun needs beside its lane: its older process calls, and the part of it that runs a program on the engine of
 * its Worker. That part is `engine-host.js` of bun-wasm, unchanged.
 */
import { startEngineHost } from "bun-wasm/engine-host"
import { LEAVE } from "../../../abi/trap.ts"
import { EBADF, ENOSYS } from "../../../abi/wire.ts"
import type { MakeAdapter } from "../adapters.ts"
import { OldCalls } from "./old-calls.ts"

interface BunExports {
  /** Whether a program is loaded that has to run on the Worker's engine. */
  readonly bunwasm_ready?: () => number
}

const make: MakeAdapter = (guest, lane) => {
  const old = new OldCalls(guest, lane)
  return {
    imports: {
      runtime_proc: old.proc,
      runtime_fs: old.fs,
      wasi_snapshot_preview1: { sock_send: () => EBADF },
      bun_package_scripts: { handoff: () => ENOSYS },
    },
    dispatch: old.dispatch,
    after(instance) {
      const { bunwasm_ready: isReady } = instance.exports as BunExports
      if (isReady?.() !== 1) return Promise.resolve(0)
      return new Promise((resolve, reject) => {
        startEngineHost({ instance, processWake: lane.news, moduleUrls: "blob", fetch: globalThis.fetch.bind(globalThis), isExecutionUnwind: (error) => error === LEAVE, onExit: resolve }).catch(reject)
      })
    },
  }
}
export default make
