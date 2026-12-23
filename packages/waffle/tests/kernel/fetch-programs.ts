/**
 * Gets what the unit tests here need and this repository doesn't have: the programs of the pinned release, and the tool that
 * splits programs. It prints the variables that name them, see `places.ts`.
 */
import { buildForkTool } from "./runner/fork-tool.ts"
import { releasedPrograms } from "./runner/places.ts"

const [programs, tool] = await Promise.all([releasedPrograms(), buildForkTool()])
console.log(`WAFFLE_TEST_PROGRAMS=${programs}\nLAB_FORK_TOOL=${tool}`)
