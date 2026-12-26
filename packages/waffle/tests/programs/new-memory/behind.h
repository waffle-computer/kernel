/* Programs that leave marks in memory, also behind their own end, and others that look for them. */
#include "marks.h"
#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

/* Each byte, because a program looks at one of its own to see whether its memory has been filled in already. */
static size_t step = 1;

static inline void take_and_leave(size_t size) { mark(more(size), size, step); }
/* From its own end on. On Linux nothing is there. A browser may still have what a larger program had. */
static inline void write_behind(size_t size) {
#ifdef __linux__
  /* It ends there, and leaves no core file. */
  prctl(PR_SET_DUMPABLE, 0);
#endif
  mark(sbrk(0), size, step);
}
static inline void look(size_t size) { printf("%zu bytes are not zero\n", count_marks(more(size), size)); }

/* Each program has it in its own file, because that is where the build looks for `fork`. */
static pid_t begin_child(void);
static inline void in_child(void (*run)(size_t), size_t size) {
  pid_t child = begin_child();
  if (child == 0) {
    run(size);
    _exit(0);
  }
  waitpid(child, NULL, 0);
}
/*
 * A child was larger, and another one writes behind its end. The memory of both may be that of their parent, as long as
 * they end soon.
 */
static inline void look_after_children(size_t size) {
  step = 4096;
  in_child(take_and_leave, size);
  in_child(write_behind, size);
  look(size);
}
/* A child that waits needs another memory than its parent. Both grow, one after the other. */
static inline void look_apart(size_t size) {
  int turn[2];
  char byte = 0;
  if (pipe(turn) < 0) _exit(4);
  pid_t child = begin_child();
  if (child == 0) {
    if (read(turn[0], &byte, 1) != 1) _exit(5);
    look(size);
    fflush(stdout);
    _exit(0);
  }
  look(size);
  fflush(stdout);
  if (write(turn[1], &byte, 1) != 1) _exit(6);
  waitpid(child, NULL, 0);
}
/* The kernel fills a place behind the end no more than on Linux, where nothing is there. Two bytes wait in the pipe. */
static int ends[2];
static char *end;
static inline void begin_to_ask(void) {
  if (pipe(ends) < 0 || write(ends[1], "ab", 2) != 2) _exit(4);
  /* The first output may need memory. */
  puts("begins");
  end = sbrk(0);
}
static inline void said(const char *what, ssize_t result) {
  printf("%s: %s\n", what, result >= 0 ? "ok" : errno == EFAULT ? "EFAULT" : strerror(errno));
}
static inline void ask(void) {
  said("read", read(ends[0], end, 1));
  said("write", write(ends[1], end, 1));
  said("random", getentropy(end + 8, 8));
}
static inline int behind(int count, char **words) {
  const char *how = count > 1 ? words[1] : "";
  size_t size = (count > 2 ? strtoul(words[2], NULL, 10) : 40) * MIB;
  if (!strcmp(how, "leave")) take_and_leave(size);
  if (!strcmp(how, "write")) write_behind(size);
  if (!strcmp(how, "look")) look(size);
  if (!strcmp(how, "children")) look_after_children(size / 5);
  if (!strcmp(how, "apart")) look_apart(size);
  return 0;
}
