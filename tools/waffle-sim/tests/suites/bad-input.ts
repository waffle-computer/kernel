import { main } from "../../cli.ts"
import { fc, type Suite } from "../../suite.ts"
import { tally } from "./tally.ts"

const refuses = fc.constant(0).map((): never => {
  throw new Error("the simulator cannot make this input")
})

await main({ suites: [{ ...(tally as Suite), input: refuses }], main: import.meta.path })
