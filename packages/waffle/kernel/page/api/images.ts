/** Whole system images: change one in one step, go back, and erase a volume that nobody can read any more. */
import type { ImagesApi } from "../types/images.ts"
import { notBuiltLater } from "./not-built.ts"

export const images: ImagesApi = { eraseCorrupt: notBuiltLater("eraseCorrupt") }
