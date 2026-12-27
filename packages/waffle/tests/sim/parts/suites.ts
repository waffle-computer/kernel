import type { AnySuite } from "../engine.ts"
import { epoll } from "./epoll/suite.ts"
import { families } from "./families/suite.ts"
import { fastCalls } from "./fast/suite.ts"
import { fifo } from "./fifo/suite.ts"
import { fileLocks } from "./file-locks/suite.ts"
import { keptFiles } from "./kept-files/suite.ts"
import { mask } from "./mask/suite.ts"
import { pipe } from "./pipe/suite.ts"
import { terminal } from "./terminal/suite.ts"

export const partSuites: readonly AnySuite[] = [
  mask,
  families,
  fastCalls,
  pipe,
  epoll,
  fifo,
  fileLocks,
  keptFiles,
  terminal,
]
