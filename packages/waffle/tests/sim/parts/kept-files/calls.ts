/** The calls of a thread at a descriptor that another thread may change. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { isEnding } from "../tables.ts"

/** The whole process ends, so this thread leaves in the middle of its call. */
export class ToldToLeave extends Error {}

/** Both answer how many bytes they have moved, or an errno below 0. */
export interface KeptCalls {
  read(fd: number, into: Uint8Array): number
  write(fd: number, bytes: Uint8Array): number
}

/** What went in before something was wrong counts. */
function writeAll(bytes: Uint8Array, write: (left: Uint8Array, sent: number) => number): number {
  let sent = 0
  while (sent < bytes.length) {
    const wrote = write(bytes.subarray(sent), sent)
    if (wrote <= 0) return sent > 0 ? sent : wrote
    sent += wrote
  }
  return sent
}

/** `slot` is the row of the thread, and not that of its process. */
export function keptCallsFor(kernel: WorkerInRust, slot: number): KeptCalls {
  const woken = (): void => {
    if (isEnding(kernel, slot)) throw new ToldToLeave()
  }
  const program = new ProgramInRust(kernel, slot, woken)
  return {
    read: (fd, into) => program.read(fd, into),
    write(fd, bytes) {
      const answer = writeAll(bytes, (_left, sent) => program.write(fd, bytes, sent))
      program.endWrite()
      return answer
    },
  }
}
