/* Memory that a program gets is zero, whatever others have left where it comes from. */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

enum { MIB = 1 << 20, STEP = 4096, MARK = 0x5a };

/* The first byte of `size` new ones. */
static inline volatile char *more(size_t size) {
  void *from = sbrk((intptr_t)size);
  if (from != (void *)-1) return from;
  puts("no memory");
  _exit(3);
}
static inline void mark(volatile char *from, size_t size) {
  for (size_t at = 0; at < size; at += STEP) from[at] = MARK;
}
static inline size_t count_marks(const volatile char *from, size_t size) {
  size_t found = 0;
  for (size_t at = 0; at < size; at++) found += from[at] != 0;
  return found;
}
static inline void take_and_leave(size_t size) { mark(more(size), size); }
/* From its own end on. On Linux nothing is there. A browser may still have what a larger program had. */
static inline void write_behind(size_t size) {
#ifdef __linux__
  /* It ends there, and leaves no core file. */
  prctl(PR_SET_DUMPABLE, 0);
#endif
  mark(sbrk(0), size);
}
static inline void look(size_t size) { printf("%zu bytes are not zero\n", count_marks(more(size), size)); }

static inline void in_child(void (*run)(size_t), size_t size) {
  pid_t child = fork();
  if (child == 0) {
    run(size);
    _exit(0);
  }
  waitpid(child, NULL, 0);
}
/* A child was larger, and another one writes behind its end. The memory of both may be that of their parent. */
static inline void look_after_children(size_t size) {
  in_child(take_and_leave, size);
  in_child(write_behind, size);
  look(size);
}
static inline int behind(int count, char **words) {
  const char *how = count > 1 ? words[1] : "";
  size_t size = 40 * MIB;
  if (!strcmp(how, "leave")) take_and_leave(size);
  if (!strcmp(how, "write")) write_behind(size);
  if (!strcmp(how, "look")) look(size);
  if (!strcmp(how, "children")) look_after_children(size / 5);
  return 0;
}
