/* What a process wrote into shared memory of a file stays in the file when the process is gone. */
#include "common.h"
#include <signal.h>
#include <sys/mman.h>

enum { SIZE = 65536 };
static void part(int fd, const char *when, off_t from) {
  char text[16] = {0};
  pread(fd, text, 5, from);
  printf("%s: %s\n", when, text);
}
static void survives(int fd, int starts_program) {
  int to[2], from[2];
  need(pipe(to), "pipe");
  need(pipe(from), "pipe");
  need(ftruncate(fd, SIZE), "ftruncate");
  pid_t child = checked(fork());
  if (child == 0) {
    char *view = mmap(NULL, SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (view == MAP_FAILED) give_up("mmap");
    memcpy(view, "first", 5);
    memcpy(view + SIZE - 5, "end..", 5);
    tell(from[1], 'm');
    hear(to[0]);
    memcpy(view, "later", 5);
    if (starts_program) execl("/tests/descriptors/mapped", "mapped", "nothing", NULL);
    _exit(0);
  }
  hear(from[0]);
  part(fd, "while it runs", 0);
  tell(to[1], 'g');
  printf("%s\n", news_of(child, 0));
  part(fd, "afterwards", 0);
  part(fd, "at the end of it", SIZE - 5);
  char *view = mmap(NULL, SIZE, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (view == MAP_FAILED) give_up("mmap");
  printf("mapped again: %.5s\n", view);
  close(fd);
  view[0] = 'L';
  printf("without its descriptor: %.5s\n", view);
}
static void ends(void) { survives(need(memfd_create("mapped", 0), "memfd_create"), 0); }
static void starts(void) { survives(need(memfd_create("mapped", 0), "memfd_create"), 1); }
static void named(void) {
  int fd = need(shm_open("/mapped", O_RDWR | O_CREAT | O_EXCL, 0600), "shm_open");
  need(shm_unlink("/mapped"), "shm_unlink");
  survives(fd, 0);
}
static void nothing(void) {}

static const struct scene SCENES[] = {{"ends", ends}, {"starts", starts}, {"named", named}, {"nothing", nothing}};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
