import { testFaults, testSeeds } from "../seed-tests.ts"
import { RARE_IN_LIVES, RARE_IN_TURNS } from "./long.ts"
import { lockLives } from "./lives/suite.ts"
import { lockTurns } from "./turns/suite.ts"

const [TURNS, LIVES] = [300, 200] as const
const isOften = (rare: readonly string[]) => (name: string) => !rare.includes(name)

testSeeds(lockTurns, TURNS)
testSeeds(lockLives, LIVES)
testFaults(lockTurns, lockTurns.mutants.map(({ name }) => name).filter(isOften(RARE_IN_TURNS)))
testFaults(lockLives, lockLives.mutants.map(({ name }) => name).filter(isOften(RARE_IN_LIVES)))
