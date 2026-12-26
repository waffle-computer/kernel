/** Adds nothing, so a program that needs none can run behind a lane too. */
import type { Adapter } from "../../../adapter.ts"

export default (): Adapter => ({ imports: {} })
