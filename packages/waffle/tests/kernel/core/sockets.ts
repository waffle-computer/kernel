/** Sockets in the small kernels of `../world.ts`. Import this before the first of them is made. */
import { modules } from "../../../kernel/core-ts/combined/modules.ts"
import { addSocketCalls, socketImports } from "../../../kernel/core-ts/terminals/socket-calls.ts"
import { Sockets } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import type { Kernel } from "../core.ts"

const known = new WeakMap<Kernel, Sockets>()
/** The tables of the sockets as TypeScript sees them, for a test that sets something up or looks. */
export function socketsOf(kernel: Kernel): Sockets {
  const sockets = known.get(kernel)
  if (!sockets) throw new Error("this kernel was made before its sockets")
  return sockets
}
modules.kernel.push((kernel) => {
  const sockets = new Sockets(kernel)
  known.set(kernel, sockets)
  kernel.onAudit = (readers, writers) => sockets.countEnds(readers, writers)
})
modules.calls.push((calls) => addSocketCalls(calls, socketsOf(calls.kernel)))
modules.imports.push((seat, guest, calls) =>
  socketImports(seat, guest, calls, socketsOf(calls.kernel)),
)
