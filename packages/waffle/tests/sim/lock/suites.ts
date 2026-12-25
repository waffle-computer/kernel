import type { AnySuite } from "../engine.ts"
import { lockLives } from "./lives/suite.ts"
import { lockTurns } from "./turns/suite.ts"

export const lockSuites: readonly AnySuite[] = [lockTurns, lockLives]
