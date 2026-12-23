import { testSeeds } from "../seed-tests.ts"
import { lateSuites } from "./late.ts"

const SEEDS = 30
const [, , , full, fullEnds] = lateSuites

testSeeds(full, SEEDS)
testSeeds(fullEnds, SEEDS)
