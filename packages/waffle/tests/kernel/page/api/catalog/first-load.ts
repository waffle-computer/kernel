/** What goes wrong when a program is loaded for the first time. Every later load is right. */
import { installPrograms } from "../../../../../kernel/page/api/catalog.ts"
import type { ProgramPackage } from "../../../../../kernel/page/types/programs.ts"
import { ExecutableFormatError } from "../../../../../proc/start-errno.ts"
import { DASH, type Place } from "../case.ts"

export type FirstLoad = (bytes: Uint8Array) => Uint8Array
export const isRight: FirstLoad = (bytes) => bytes
export const fails: FirstLoad = () => {
  throw new Error("the first load fails")
}
export const isCutOff: FirstLoad = (bytes) => bytes.slice(0, bytes.length >> 1)

/** What `dash` says about it on its first line. */
export const ioError = (path: string): string => `${DASH}: 1: ${path}: I/O error\n`
/** What `dash` prints when it starts the program twice, and why the page refused what it loaded. */
export async function startTwice(place: Place, path: string, pkg: ProgramPackage) {
  const refused: string[] = []
  await installPrograms(place.runtime, [pkg], {
    onLoad: (_, state) => {
      if ("error" in state && state.error instanceof ExecutableFormatError)
        refused.push(state.error.code)
    },
  })
  const { out, err } = await place.sh(`${path}; echo $?; ${path}`)
  return { out, err, refused }
}
