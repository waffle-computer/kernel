/* Fills its memory in blocks of less than a page, as a program with many objects does, until there is no more. */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

enum { BLOCK = 60000, PAGE = 65536, MOST_GROWTHS = 40 };

#ifdef BEHIND_LANE
#define ADAPTER(name) __attribute__((import_module("heap"), import_name(#name)))
/* How often the engine has made the memory larger. */
int grown(void) ADAPTER(grown);
/* The adapter writes 7 there, through the bytes that the kernel gives it. */
void write_seven(char *at) ADAPTER(write_seven);
#endif

static int out;
/* Without this the compiler leaves out blocks that nobody reads. */
static char *volatile last;
/* The memory may be larger than the program knows, and what is there is not the program's. */
static int is_refused(char *at) {
  errno = 0;
  return write(out, at, 1) == -1 && errno == EFAULT;
}
int main(void) {
  int ends[2], refused = 1, written = 1;
  if (pipe(ends)) return 1;
  out = ends[1];
  for (size_t before = 0;;) {
    char *block = malloc(BLOCK);
    if (!block) break;
    last = block;
    block[0] = 1;
    block[BLOCK - 1] = 1;
#ifdef BEHIND_LANE
    write_seven(block + BLOCK - 1);
    written &= block[BLOCK - 1] == 7;
#endif
    size_t pages = __builtin_wasm_memory_size(0);
    if (pages != before) refused &= is_refused((char *)(pages * PAGE));
    before = pages;
  }
  int no_memory = errno == ENOMEM;
  printf("the last pages: %zu\nENOMEM: %d\n", __builtin_wasm_memory_size(0), no_memory);
  printf("right behind the end: %s\n", refused ? "EFAULT" : "it can be read");
#ifdef BEHIND_LANE
  printf("the adapter's bytes in each block: %d\n", written);
  if (grown() > MOST_GROWTHS) fprintf(stderr, "grown %d times\n", grown());
  printf("grown at most %d times: %d\n", MOST_GROWTHS, grown() <= MOST_GROWTHS);
#endif
  return 0;
}
