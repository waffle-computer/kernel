/* `sys/inotify.h`, and the flag that only Waffle has. */
#include <sys/inotify.h>
#ifdef __wasm__
/* All that is below a directory, with paths in place of names. */
#define IN_RECURSIVE 0x8000000
#endif
