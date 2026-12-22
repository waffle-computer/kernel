/// <reference lib="webworker" />
/** The disk Worker, or one that copies a ready volume. Its listener has to be the first: browsers go by that order here. */
import "./copy.ts"
import "../../combined/disk-worker.ts"
