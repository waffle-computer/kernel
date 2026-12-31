import { testListEnds } from "../disk/list-ends-tests.ts"
import { diskInRustWith } from "./disk-suites.ts"

testListEnds("rust", diskInRustWith)
