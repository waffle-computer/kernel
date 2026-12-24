/* What a program needs for its libraries. */
#include "library.h"
#include <sched.h>
#include <stdlib.h>

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("signal"))) int next_signal(int signal, int mode);
enum { TAKE_HANDLED = 0, LOOK_FOR_FATAL = 4 };
void library_checkpoint(void) {
  next_signal(0, LOOK_FOR_FATAL);
  next_signal(0, TAKE_HANDLED);
  /* Neither lets others run that share the thread with this program. */
  sched_yield();
}
#else
void library_checkpoint(void) {}
#endif

/* The memory of a library, for as long as the program runs. */
void *library_memory(size_t size, size_t alignment) {
  if (alignment < sizeof(void *)) alignment = sizeof(void *);
  return aligned_alloc(alignment, (size + alignment - 1) / alignment * alignment);
}

enum { MOST_PLUGINS = 4 };
static const struct plugin *plugins[MOST_PLUGINS];
/* Volatile, or the compiler runs the program's constructors itself, as if nobody could have registered before. */
static volatile int plugin_count;
void plugin_register(const struct plugin *plugin) { plugins[plugin_count++] = plugin; }
