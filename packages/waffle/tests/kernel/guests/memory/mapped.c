/* Maps a file and compares every page with what `fill` wrote there: at its start, the number of the page. */
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define PAGE 4096

static int fail(const char *what) {
  perror(what);
  return 1;
}
static int fill(const char *path, int pages) {
  static char page[PAGE];
  int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, 0644);
  if (fd < 0) return fail("open");
  for (int i = 0; i < pages; i++) {
    memcpy(page, &i, sizeof i);
    if (write(fd, page, PAGE) != PAGE) return fail("write");
  }
  return close(fd);
}
static int compare(const char *path, int pages) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return fail("open");
  const char *all = mmap(NULL, (size_t)pages * PAGE, PROT_READ, MAP_PRIVATE, fd, 0);
  if (all == MAP_FAILED) return fail("mmap");
  close(fd);
  int wrong = 0;
  for (int i = 0; i < pages; i++) wrong += memcmp(all + (size_t)i * PAGE, &i, sizeof i) != 0;
  printf("%d pages, %d wrong\n", pages, wrong);
  return munmap((void *)all, (size_t)pages * PAGE);
}
int main(int argc, char **argv) {
  if (argc != 4) return 2;
  int pages = atoi(argv[3]);
  return strcmp(argv[1], "fill") == 0 ? fill(argv[2], pages) : compare(argv[2], pages);
}
