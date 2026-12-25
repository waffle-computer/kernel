/**
 * Collects the C programs that a run with these arguments would build, and fails when two of them have one name, or one has that of
 * a released program. It is a program of its own because the suites bring the cases of a page, and some of those replace `Worker`,
 * which no test under Bun may do.
 */
import { fetchPinnedCatalog } from "../../../../../tools/program-release.ts"
import { readCommand } from "./command.ts"
import { guestsOf } from "./prepare.ts"
import { eachOnce, refuseReleasedNames } from "./programs.ts"

const { jobs, wanted } = readCommand(process.argv.slice(2))
const guests = eachOnce(await guestsOf(jobs, wanted))
const { families } = await fetchPinnedCatalog()
refuseReleasedNames(
  guests,
  families.flatMap(({ programs }) => programs),
)
console.log(guests.length)
