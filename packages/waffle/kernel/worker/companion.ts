/** Where a Worker gets the second module of a program, which its forked processes go on in. */
import {
  companionOf,
  copiesUrl,
  fetchCopies,
  forkInside,
  isPacked,
  nameOfCopies,
} from "./compile.ts"
import { forkFilesOf } from "./fork-files.ts"
import { forkTool } from "./fork-tool.ts"
import type { HostOptions } from "./options.ts"

const ofSystem = (name: string): string => `/programs/${name}`

/**
 * It comes with a program that the build has prepared, and is made here for any other one. The system's own programs have the
 * first `systemPrograms` numbers, and the page's server has their files. Those of packages are where the package says.
 */
export const companionBeside =
  (systemPrograms: number): HostOptions["companion"] =>
  async (source, module, file, signal, program) => {
    const inside = forkInside(module)
    if (inside) return WebAssembly.compile(inside)
    if (!isPacked(source)) return WebAssembly.compile(companionOf(source, await forkTool(signal)))
    if (program < systemPrograms)
      return fetchCopies(module, copiesUrl(module, file, ofSystem), signal)
    const url = (await forkFilesOf(program, signal))[file]
    if (url === undefined)
      throw new Error(`its package has no address for ${nameOfCopies(module, file)} in forkFiles`)
    return fetchCopies(module, url, signal)
  }
