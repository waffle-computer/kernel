import { main } from "../../../../tools/waffle-sim/cli.ts"
import { suites } from "./suites.ts"

await main({ suites, main: import.meta.path })
