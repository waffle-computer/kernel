import { testNewVolume } from "./new-volume-tests.ts"
import { diskSuite, orderSuite, tornSuites } from "./suite.ts"

testNewVolume(diskSuite, orderSuite, tornSuites)
