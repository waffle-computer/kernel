/* Takes pairs of a file and a place in it. Maps each place as shared, to read it and to change it, and prints what it finds there. Its
 * own memory is shared, so the kernel can share files of its store with it. */
#define WAFFLE_SHARED_MAPPINGS
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#define LENGTH 100

static void maps(const char *what, int fd, off_t place, int prot) {
  char *map = mmap(NULL, LENGTH, prot, MAP_SHARED, fd, place);
  printf("%s: %s\n", what, map == MAP_FAILED ? strerror(errno) : map);
  if (map != MAP_FAILED) munmap(map, LENGTH);
}
int main(int argc, char **argv) {
  for (int i = 1; i + 1 < argc; i += 2) {
    int fd = open(argv[i], O_RDWR);
    if (fd < 0) fd = open(argv[i], O_RDONLY);
    off_t place = atoll(argv[i + 1]);
    maps("reads", fd, place, PROT_READ);
    maps("changes", fd, place, PROT_READ | PROT_WRITE);
    close(fd);
  }
  return 0;
}
