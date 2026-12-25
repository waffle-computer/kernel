/**
 * Gets what the unit tests here need and this repository doesn't have: the programs of the pinned release. It prints the
 * variable that names them, see `places.ts`.
 */
import { releasedPrograms } from "./runner/places.ts"

console.log(`WAFFLE_TEST_PROGRAMS=${await releasedPrograms()}`)
