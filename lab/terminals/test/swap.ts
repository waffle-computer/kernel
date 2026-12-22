/** Loaded before main's terminal tests: they then test the rules on shared words. */
import { mock } from "bun:test"
import { SharedDiscipline } from "./like-main.ts"

mock.module(`${import.meta.dir}/../../../packages/waffle/proc/tty/discipline.ts`, () => ({ TtyDiscipline: SharedDiscipline }))
