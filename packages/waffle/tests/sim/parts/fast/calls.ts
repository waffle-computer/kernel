/** The calls that copy and close a descriptor, whichever core the kernel has. */
import { ProgramInRust } from "../../rust/program.ts"
import { fastCallsOf, type Tables } from "../tables.ts"

export interface FastCalls {
  /** The copy has the first free number from `target` on. Below 0 it is an errno. */
  dup(fd: number, target: number): number
  /** 0, or an errno. */
  close(fd: number): number
}
export function fastCallsFor({ kernel, files }: Tables, slot: number): FastCalls {
  if (!files) return new ProgramInRust(kernel, slot)
  const { dup, close } = fastCallsOf({ kernel, files })
  return { dup: (fd, target) => dup(slot, fd, target, 0), close: (fd) => close(slot, fd) }
}
