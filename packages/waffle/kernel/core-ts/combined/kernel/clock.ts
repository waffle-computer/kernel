/** Moments that several Workers compare. Each has a `performance.now()` that began when it did. */
export const sharedNow = (): number => performance.timeOrigin + performance.now()
/** The same moment on this Worker's own clock. */
export const ofShared = (moment: number): number => moment - performance.timeOrigin
