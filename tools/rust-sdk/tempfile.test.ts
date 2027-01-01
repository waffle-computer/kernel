import { test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

/** The numbers each C library gives the errors the command provokes. */
const errors = (exists: number, missing: number, directory: number, descriptor: number) =>
  `EEXIST ${exists}\nENOENT ${missing}\nEISDIR ${directory}\nEBADF ${descriptor}\n`

test(
  "unmodified tempfile persists files through rustix, and both errno releases read libc's errno",
  () =>
    checkPorts({
      directory: "tempfile",
      ports: ["errno@0.2.8", "errno@0.3.14", "getrandom@0.4.3", "rustix@1.1.4"],
      host: errors(17, 2, 21, 9) + "temporary files ok\n",
      guest: errors(20, 44, 31, 8) + "temporary files ok\n",
    }),
  TEST_CAP_MS,
)
