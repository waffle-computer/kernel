/**
 * Collects the C programs that a run with these arguments would build, and fails when two of them have one name. It is a program of
 * its own because the suites bring the cases of a page, and some of those replace `Worker`, which no test under Bun may do.
 */
import { readCommand } from "./command.ts"
import { guestsOf } from "./prepare.ts"
import { eachOnce } from "./programs.ts"

const { jobs, wanted } = readCommand(process.argv.slice(2))
console.log(eachOnce(await guestsOf(jobs, wanted)).length)
