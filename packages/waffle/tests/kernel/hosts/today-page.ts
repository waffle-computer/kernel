import { expose } from "./in-page.ts"
import { fetchedPrograms } from "./programs.ts"
import { TodayMachine } from "./today.ts"

expose(new TodayMachine(fetchedPrograms, { filesystem: { storage: "opfs" } }))
