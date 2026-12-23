/* Which file system a file is on, and what kind of file it is. */
#define _GNU_SOURCE 1
#include "files.h"
#include <sys/statfs.h>
#include <sys/statvfs.h>

static struct stat stat_of_fd(int fd) {
  struct stat found;
  must(fstat(fd, &found) == 0, "fstat");
  return found;
}
static dev_t device_of(const char *path) { return stat_of(path).st_dev; }

static void numbers(void) {
  static const char *const roots[] = {"/work", "/dev", "/proc"};
  put("file", "x");
  MUST(mkdir("dir", 0755) == 0);
  for (int one = 0; one < 3; one++)
    for (int other = one + 1; other < 3; other++)
      printf("%s and %s: %s\n", roots[one], roots[other],
             device_of(roots[one]) == device_of(roots[other]) ? "one file system" : "two file systems");
  int zeros = device_of("/work") == 0 || device_of("/dev") == 0;
  printf("without a number: %d\n", zeros);
  printf("a file is where its folder is: %d %d\n", device_of("file") == device_of("/work"),
         device_of("dir") == device_of("/work"));
  printf("a file and a folder are two files: %d\n", !is_same(stat_of("file"), stat_of("dir")));
}
static void null_twice(void) {
  int fd = open("/dev/null", O_RDWR);
  MUST(fd >= 0);
  struct stat by_name = stat_of("/dev/null"), by_fd = stat_of_fd(fd);
  printf("one file: %d, a %s, one device number: %d, %lld blocks\n", is_same(by_name, by_fd), kind_of(by_fd),
         by_name.st_rdev == by_fd.st_rdev, (long long)by_fd.st_blocks);
}
static void pipes(void) {
  int ends[2];
  MUST(pipe(ends) == 0 && mkfifo("fifo", 0644) == 0);
  struct stat one = stat_of_fd(ends[0]), other = stat_of_fd(ends[1]), named = stat_of("fifo");
  printf("a pipe is a %s, %lld blocks, on one file system: %d\n", kind_of(one), (long long)one.st_blocks,
         one.st_dev == other.st_dev);
  printf("a named one is a %s of %lld bytes, where its name is: %d\n", kind_of(named), (long long)named.st_size,
         named.st_dev == device_of("/work"));
  printf("and not where pipes are: %d\n", named.st_dev != one.st_dev);
}
static void pipe_ends(void) {
  int ends[2], others[2];
  MUST(pipe(ends) == 0 && pipe(others) == 0);
  printf("both ends are one file: %d\n", is_same(stat_of_fd(ends[0]), stat_of_fd(ends[1])));
  printf("another pipe is too: %d\n", is_same(stat_of_fd(ends[0]), stat_of_fd(others[0])));
}

static int is_type(const struct statfs *one, const struct statfs *other) {
  return one->f_type == other->f_type && one->f_bsize == other->f_bsize && one->f_blocks == other->f_blocks;
}
static void volumes(void) {
  struct statfs folder, file, fifo, null;
  put("file", "x");
  MUST(mkfifo("fifo", 0644) == 0 && statfs("/work", &folder) == 0);
  TRY(statfs("file", &file));
  TRY(statfs("fifo", &fifo));
  TRY(statfs("/dev/null", &null));
  printf("a file is on its folder's: %d, a fifo too: %d\n", is_type(&file, &folder), is_type(&fifo, &folder));
  printf("names of up to %ld bytes, blocks of %ld, less free than there is: %d\n", (long)folder.f_namelen,
         (long)folder.f_bsize, folder.f_bfree <= folder.f_blocks && folder.f_bavail <= folder.f_bfree);
}
static void open_volumes(void) {
  struct statfs folder, open_file, open_fifo;
  put("file", "x");
  MUST(mkfifo("fifo", 0644) == 0 && statfs("/work", &folder) == 0);
  int fd = open("file", O_RDONLY), both = open("fifo", O_RDWR);
  TRY(fstatfs(fd, &open_file));
  TRY(fstatfs(both, &open_fifo));
  printf("an open file is on its folder's: %d, a fifo too: %d\n", is_type(&open_file, &folder),
         is_type(&open_fifo, &folder));
  TRY(unlink("file"));
  TRY(fstatfs(fd, &open_file));
  printf("still there: %d\n", is_type(&open_file, &folder));
  TRY(fstatfs(-1, &open_file));
}
static void volume_errors(void) {
  struct statfs found;
  MUST(mkdir("dir", 0755) == 0 && symlink("loop", "loop") == 0);
  put("dir/file", "x");
  TRY(statfs("missing", &found));
  TRY(statfs("missing/file", &found));
  TRY(statfs("dir/file/", &found));
  TRY(statfs("dir/file/more", &found));
  TRY(statfs("loop", &found));
  TRY(statfs("", &found));
  MUST(chmod("dir", 0600) == 0);
  TRY(statfs("dir/file", &found));
  TRY(statfs("dir", &found));
  MUST(chmod("dir", 0700) == 0);
}

SCENES({"numbers", numbers}, {"null-twice", null_twice}, {"pipes", pipes}, {"pipe-ends", pipe_ends},
       {"volumes", volumes}, {"open-volumes", open_volumes}, {"volume-errors", volume_errors})
