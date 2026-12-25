/** The Worker of one program behind a lane, with all functions of its realm: Bun ends when a Worker loses some of them. */
import { newBroken, wrapped } from "../../../kernel/abi/gate.ts"
import type { GuestImport } from "../../../kernel/abi/imports.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import type { RunnerStart, ToWaiting } from "../../../kernel/lane/lane-host.ts"
import type { RunnerInit } from "../../../kernel/lane/messages.ts"
import { ALWAYS } from "../../../kernel/lane/shapes.ts"
import { Ask } from "../../../kernel/worker/first-memory.ts"
import { takePageClock } from "../../../kernel/worker/page-clock.ts"

interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_ask?: WebAssembly.Table
}
function run(caller: Caller, guest: Guest, { module, outside, argv, environ }: RunnerStart): void {
  const wanted = WebAssembly.Module.imports(module) as readonly GuestImport[]
  const imports: WebAssembly.Imports = caller.imports(wanted.concat(ALWAYS), argv, environ)
  const env = outside && { ...imports.env, memory: new WebAssembly.Memory(outside) }
  const instance = new WebAssembly.Instance(module, env ? { ...imports, env } : imports)
  const { memory, _start, __waffle_ask } = instance.exports as unknown as Exports
  guest.bind(memory)
  __waffle_ask?.set(
    Ask.PAUSE,
    wrapped("i", () => 0, newBroken()),
  )
  caller.begins()
  _start()
  caller.end(0, 0)
}
onmessage = ({ data: { lane, port, spins } }: MessageEvent<RunnerInit>) => {
  takePageClock((question) => postMessage(question))
  const guest = new Guest()
  const caller = new Caller(lane, guest, { spins })
  port.onmessage = ({ data }: MessageEvent<ToWaiting>) => {
    // Its programs have no code in JavaScript.
    if ("ahead" in data) return
    try {
      run(caller, guest, data)
    } catch (error) {
      if (error !== LEAVE) throw error
    }
  }
}
