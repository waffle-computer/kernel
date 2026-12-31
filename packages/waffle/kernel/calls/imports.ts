/** Everything that a program imports from the host. The core takes the place of what it makes itself, see `RustCore.beside`. */
import type { WorkerCalls } from "../worker/task/binding.ts"
import type { Task } from "../worker/task/task.ts"
import { type AddedImport, type GuestImport, hostImports } from "../abi/imports.ts"
import { blockingImport, type Placement, type Seat } from "../abi/placement.ts"
import type { Guest } from "../abi/wire.ts"
import { threadImports } from "../threads/imports.ts"
import { releasedInRust } from "../abi/today/released.ts"

/** What this Worker adds. */
function bound(
  seat: Seat<Task>,
  call: AddedImport,
  placement: Placement<Task>,
): WebAssembly.ImportValue {
  if (typeof call !== "function") return blockingImport(placement, seat, call)
  return placement.plain(seat, call as WebAssembly.ImportValue, "i".repeat(call.length))
}

export function makeGuestImports(
  wanted: readonly GuestImport[],
  seat: Seat<Task>,
  guest: Guest,
  calls: WorkerCalls,
  placement: Placement<Task>,
): WebAssembly.Imports {
  seat.notes.push(calls.noteOf(seat))
  const imports = hostImports(wanted, seat, guest, calls, placement, () =>
    releasedInRust(seat, guest, calls.core, calls.kernel, calls),
  ) as Record<string, Record<string, WebAssembly.ImportValue>>
  const threads = threadImports(seat, guest, calls, placement)
  const host = calls.hostImports(seat, guest)
  for (const { module, name } of wanted) {
    const key = `${module}.${name}`
    const added = host[key]
    const thread = threads[key]
    if (added) imports[module]![name] = bound(seat, added, placement)
    else if (thread) imports[module]![name] = thread()
  }
  return imports
}
