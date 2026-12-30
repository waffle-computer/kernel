import { test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

test(
  "three direct getrandom versions and transitive OsRng run on host and Waffle",
  () =>
    checkPorts({
      directory: "getrandom",
      ports: ["getrandom@0.2.17", "getrandom@0.3.4", "getrandom@0.4.3"],
      host: "host ok\n",
      guest: "getentropy ok\n",
    }),
  TEST_CAP_MS,
)
