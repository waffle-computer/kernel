/** Loading the terminal installer attaches TypeScript tables to every Kernel in this realm. */
import { watchesFor } from "../../../../kernel/core-install.ts"
import { addFeatures } from "../../../../kernel/features.ts"
import { useFeatures } from "./lives-program.ts"

export { subject } from "./lives-program.ts"
useFeatures(addFeatures, watchesFor)
