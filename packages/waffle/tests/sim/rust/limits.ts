/**
 * How often a call asks for names before it hears that memory is too small. The kernel's limit is 4096, and the disk Worker brings
 * all names of a few folders for each of them. No path here has so many folders.
 */
export const NAMES_MOST = 128
