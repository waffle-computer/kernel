import { test } from "bun:test"
import { TEST_CAP_MS } from "./caps.ts"
import { checkPorts } from "./port-project.ts"

test(
  "private Unix command preserves link times, maps a short file, decompresses, takes a backtrace and rolls back SQLite",
  () =>
    checkPorts({
      directory: "dependencies",
      ports: ["backtrace@0.3.76", "filetime@0.2.29", "getrandom@0.4.3"],
      host: "unix dependencies ok\n",
      guest: "mappings ok\nunix dependencies ok\n",
      env: {
        LIBSQLITE3_FLAGS:
          "-USQLITE_THREADSAFE -DSQLITE_THREADSAFE=0 -DLONGDOUBLE_TYPE=double -DSQLITE_OMIT_WAL -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_TEMP_STORE=3",
      },
    }),
  TEST_CAP_MS,
)
