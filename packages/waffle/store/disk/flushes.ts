/**
 * Safari and Firefox on Apple's systems do not say in which order flushes reach the disk. So after a power cut, any of
 * the last few that had returned can be missing, although later writes are there. This many, and not more.
 */
export const APART = 4

/**
 * From how many flushes on something may be written that needs what flush number `flush` brings: its own and as many as
 * can be missing. The new write can arrive before the flush that it goes with, so that one does not count. For files in
 * memory `apart` is 0, because nothing of them is left after a power cut.
 */
export const isThereFrom = (flush: number, apart = APART): number => flush + apart

/**
 * The same for a root record that went over an older whole one, and only for writing the other record. That one flush less
 * is enough, because no single write can leave the volume without a record: if this one is missing, the older one is still
 * in its place. Only whoever wrote it knows that there was one. The file doesn't say it. This counts on a power cut that
 * tears at most one of the two records. Each fits into one sector, and no flush has both.
 */
export const isRecordThereFrom = (flush: number): number => isThereFrom(flush) - 1
