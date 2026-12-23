/* Memory with a name: `shm_open`. */
#define _GNU_SOURCE
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>

#include "pieces.h"

static int make(const char *name) {
  int fd = shm_open(name, O_RDWR | O_CREAT | O_EXCL, 0600);
  MUST(fd >= 0);
  return fd;
}
static const char *open_as(const char *name, int flags) {
  int fd = shm_open(name, flags, 0600);
  const char *text = outcome(fd >= 0);
  if (fd >= 0) close(fd);
  return text;
}

static void flags(void) {
  printf("one that is not there: %s\n", open_as("/piece", O_RDWR));
  int fd = make("/piece");
  printf("closes at exec: %d\n", (fcntl(fd, F_GETFD) & FD_CLOEXEC) != 0);
  printf("a new one where one is: %s\n", open_as("/piece", O_RDWR | O_CREAT | O_EXCL));
  printf("that one or a new one: %s\n", open_as("/piece", O_RDWR | O_CREAT));
  printf("the name without a slash: %s\n", open_as("piece", O_RDWR));
  MUST(write(fd, "abc", 3) == 3);
  printf("emptied: %s, ", open_as("/piece", O_RDWR | O_TRUNC));
  printf("%lld bytes\n", (long long)lseek(fd, 0, SEEK_END));
  int reader = shm_open("/piece", O_RDONLY, 0);
  MUST(reader >= 0);
  printf("make it longer through one for reading: %s\n", outcome(ftruncate(reader, 8) == 0));
  MUST(shm_unlink("/piece") == 0);
}

static void names(void) {
  char longest[NAME_MAX + 3];
  memset(longest, 'n', sizeof longest);
  longest[0] = '/';
  longest[NAME_MAX + 2] = 0;
  printf("%d bytes: %s\n", NAME_MAX + 1, open_as(longest, O_RDWR | O_CREAT));
  longest[NAME_MAX + 1] = 0;
  printf("%d bytes: %s\n", NAME_MAX, open_as(longest, O_RDWR | O_CREAT));
  MUST(shm_unlink(longest) == 0);
  printf("only a slash: %s\n", open_as("/", O_RDWR | O_CREAT));
  printf("a slash inside: %s\n", open_as("/a/b", O_RDWR | O_CREAT));
  printf("unlink one that is not there: %s\n", outcome(shm_unlink("/nobody") == 0));
}

static void removed(void) {
  int old = make("/piece");
  MUST(ftruncate(old, (off_t)PIECE(1)) == 0);
  char *mapped = SHARED(old, 1);
  strcpy(mapped, "old");
  MUST(shm_unlink("/piece") == 0);
  printf("the name is gone: %s\n", open_as("/piece", O_RDWR));
  int fresh = make("/piece");
  MUST(ftruncate(fresh, (off_t)PIECE(1)) == 0);
  printf("a new one is empty: %s\n", bytes_at(fresh, 0, 3));
  MUST(pwrite(fresh, "new", 3, 0) == 3);
  printf("and the old one still there: %s, %s\n", mapped, bytes_at(old, 0, 3));
  MUST(shm_unlink("/piece") == 0);
}

static void may(void) {
  umask(022);
  int fd = shm_open("/piece", O_RDWR | O_CREAT | O_EXCL, 0666);
  struct stat about;
  MUST(fd >= 0 && fstat(fd, &about) == 0);
  printf("mode %o, mine: %d\n", about.st_mode & 07777, about.st_uid == geteuid());
  MUST(fchmod(fd, 0400) == 0);
  printf("for writing without permission: %s\n", open_as("/piece", O_RDWR));
  printf("for reading: %s\n", open_as("/piece", O_RDONLY));
  MUST(shm_unlink("/piece") == 0);
}

/* It was there before this program. */
static void shows(void) {
  int fd = shm_open("/piece", O_RDONLY, 0);
  char text[40];
  MUST(fd >= 0);
  ssize_t got = read(fd, text, sizeof text);
  MUST(got > 0 && shm_unlink("/piece") == 0);
  printf("%.*s", (int)got, text);
}

int main(int argc, char **argv) {
  static const struct scene scenes[] = {
      {"flags", flags}, {"names", names}, {"removed", removed}, {"may", may}, {"shows", shows}};
  return PLAY(scenes, argc, argv);
}
