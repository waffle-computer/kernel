/** Each takes 60 bytes or more in every engine, so these are 16 KB. */
const FRAMES_AHEAD = 256
const goDeep = (frames: number): number => (frames === 0 ? 0 : goDeep(frames - 1) + 1)

/** Throws at once when the stack is nearly full, and not in the middle of what follows. */
export const tryStack = (): void => void goDeep(FRAMES_AHEAD)
