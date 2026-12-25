/** Whole volumes of a page. What works on them is loaded with the first call. */
import type { ImagesApi } from "../types/images.ts"

export const images: ImagesApi = {
  async eraseCorrupt(...given) {
    const { eraseCorrupt } = await import("../own/images/erase.ts")
    return eraseCorrupt(...given)
  },
}
