/** Whole system images: change one in one step, go back, and erase a volume that nobody can read any more. */
import type { WorkspacesApi } from "../../../vfs/public/types.ts"
import { notBuiltLater } from "./not-built.ts"

export type ImagesApi = Pick<WorkspacesApi, "eraseCorrupt">

export const images: ImagesApi = { eraseCorrupt: notBuiltLater("eraseCorrupt") }
