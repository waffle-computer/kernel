/* A file that the first thread opened, in another thread: the same place in it, and the same facts about it. */
#include "common.h"
#include <pthread.h>
#include <signal.h>

static char all[64 * KIB];
static ssize_t size;
static int file;
static atomic_int turn;

static int is_same(const struct stat *one, const struct stat *other) {
  return one->st_dev == other->st_dev && one->st_ino == other->st_ino && one->st_mode == other->st_mode &&
         one->st_size == other->st_size;
}
/* The next bytes are those at this place. */
static int reads_at(off_t place, size_t count) {
  char some[16] = {0};
  return read(file, some, count) == (ssize_t)count && memcmp(some, all + place, count) == 0;
}
static void *in_thread(void *arg) {
  const char *path = arg;
  struct stat open_one, by_name;
  must(fstat(file, &open_one), "fstat");
  must(stat(path, &by_name), "stat");
  printf("a file %d, of its size %d, the same by its name %d, ", S_ISREG(open_one.st_mode), open_one.st_size == size,
         is_same(&open_one, &by_name));
  printf("its place %s, ", answer(lseek(file, 0, SEEK_CUR)));
  printf("reads on %d\n", reads_at(6, 4));
  turn = 1;
  until(&turn, 2);
  char some[8] = {0};
  printf("the first thread moved it to %s, ", answer(lseek(file, 0, SEEK_CUR)));
  printf("pread leaves it: %d, ", pread(file, some, 3, 2) == 3 && memcmp(some, all + 2, 3) == 0);
  printf("%s, pwrite %s, ", answer(lseek(file, 2, SEEK_CUR)), answer(pwrite(file, "x", 1, 0)));
  int copy = must(dup(file), "dup");
  printf("a copy moves both: %s ", answer(lseek(copy, 3, SEEK_CUR)));
  printf("%s\n", answer(lseek(file, 0, SEEK_CUR)));
  close(copy);
  return NULL;
}
static void text(char *path) {
  file = must(open(path, O_RDONLY), "open");
  size = must(read(file, all, sizeof all), "read");
  must(lseek(file, 6, SEEK_SET), "lseek");
  pthread_t thread = start(in_thread, path);
  until(&turn, 1);
  must(lseek(file, 5, SEEK_CUR), "lseek");
  turn = 2;
  pthread_join(thread, NULL);
  /* 6, 4 read, 5 on, 2 on, and 3 on with the copy. */
  printf("the first thread goes on at %s: ", answer(lseek(file, 0, SEEK_CUR)));
  printf("%d, ", reads_at(20, 2));
  must(lseek(file, 0, SEEK_END), "lseek");
  printf("at the end: %s\n", answer(read(file, all, 1)));
}
static void *null_in_thread(void *arg) {
  struct stat open_one, by_name, first = *(struct stat *)arg;
  must(fstat(file, &open_one), "fstat");
  must(stat("/dev/null", &by_name), "stat");
  char what;
  printf("/dev/null is a device %d, for both threads %d, by its name %d, ", S_ISCHR(open_one.st_mode),
         is_same(&open_one, &first), is_same(&open_one, &by_name));
  printf("write %s, read %s\n", answer(write(file, "abc", 3)), answer(read(file, &what, 1)));
  return NULL;
}
static void null(void) {
  struct stat first;
  file = must(open("/dev/null", O_RDWR), "open");
  must(fstat(file, &first), "fstat");
  pthread_join(start(null_in_thread, &first), NULL);
}

int main(int count, char **args) {
  begin();
  if (strcmp(args[1], "/dev/null") == 0) null();
  else text(args[1]);
  return 0;
}
