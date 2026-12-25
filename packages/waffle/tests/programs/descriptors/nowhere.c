/* Reads and writes of nothing, whose address is none that a program can have. */
#include "common.h"
#include <sys/uio.h>

#ifdef __wasi__
#define OUTSIDE ((void *)-16)
#else
/* On Linux nothing is that low in a program. */
#define OUTSIDE ((void *)16)
#endif

static void moves(const char *what, ssize_t moved) {
  if (moved < 0) printf("%s: %s\n", what, error_name(errno));
  else printf("%s: %zd\n", what, moved);
}

int main(void) {
  begin();
  int ends[2];
  need(pipe(ends), "pipe");
  char to[2] = "";
  struct iovec from_two[3] = {{"a", 1}, {OUTSIDE, 0}, {"b", 1}};
  struct iovec into_two[3] = {{to, 1}, {OUTSIDE, 0}, {to + 1, 1}};
  moves("write nothing", write(ends[1], OUTSIDE, 0));
  moves("read nothing", read(ends[0], OUTSIDE, 0));
  moves("no pieces for readv", readv(ends[0], OUTSIDE, 0));
  moves("no pieces for writev", writev(ends[1], OUTSIDE, 0));
  moves("an empty piece between two others for writev", writev(ends[1], from_two, 3));
  moves("and for readv", readv(ends[0], into_two, 3));
  printf("it has read %.2s\n", to);
  moves("write one byte", write(ends[1], OUTSIDE, 1));
  /* Our C library looks at the list of `writev` itself. */
  moves("one piece for readv", readv(ends[0], OUTSIDE, 1));
  return 0;
}
