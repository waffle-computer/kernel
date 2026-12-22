// Files that several processes use at once, and files that must survive. Usage: files WHAT [ARGS]
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

static int fail(const char *what) {
  printf("%s: %s\n", what, strerror(errno));
  return 1;
}

// Parent and child write through one description, so the file has both and nothing is overwritten.
static int shared(const char *path, int rounds) {
  int fd = open(path, O_CREAT | O_TRUNC | O_WRONLY, 0644);
  if (fd < 0) return fail("open");
  pid_t child = fork();
  if (child < 0) return fail("fork");
  char line[16];
  memset(line, child ? 'p' : 'c', sizeof line);
  line[15] = '\n';
  for (int i = 0; i < rounds; i++)
    if (write(fd, line, sizeof line) != sizeof line) return fail("write");
  if (!child) _exit(0);
  int status;
  if (waitpid(child, &status, 0) != child || status) return fail("wait");
  struct stat st;
  fstat(fd, &st);
  printf("%lld %lld\n", (long long)st.st_size, (long long)lseek(fd, 0, SEEK_CUR));
  return 0;
}

// Two readers of one description take turns, and together they get every byte once.
static int readers(const char *path) {
  int fd = open(path, O_RDONLY);
  int back[2];
  if (fd < 0 || pipe(back)) return fail("open");
  pid_t child = fork();
  unsigned long long sum = 0, count = 0;
  unsigned char part[777];
  for (ssize_t n; (n = read(fd, part, sizeof part)) > 0; count += n)
    for (ssize_t i = 0; i < n; i++) sum += part[i];
  if (!child) {
    unsigned long long mine[2] = {sum, count};
    write(back[1], mine, sizeof mine);
    _exit(0);
  }
  unsigned long long other[2];
  if (read(back[0], other, sizeof other) != sizeof other) return fail("pipe");
  waitpid(child, 0, 0);
  printf("%llu %llu\n", sum + other[0], count + other[1]);
  return 0;
}

// `count` lines of 32 bytes at the end of a file, however many others do the same.
static int append(const char *path, const char *mark, int count) {
  int fd = open(path, O_CREAT | O_WRONLY | O_APPEND, 0644);
  if (fd < 0) return fail("open");
  char line[33];
  for (int i = 0; i < count; i++) {
    snprintf(line, sizeof line, "%s %029d\n", mark, i);
    if (write(fd, line, 32) != 32) return fail("write");
  }
  return 0;
}

// A file without a name keeps its bytes until it is closed.
static int unlinked(const char *path) {
  int fd = open(path, O_CREAT | O_RDWR | O_EXCL, 0600);
  if (fd < 0) return fail("open");
  if (unlink(path) || write(fd, "still here\n", 11) != 11) return fail("unlink");
  struct stat st;
  if (stat(path, &st) == 0) return puts("it has its name"), 1;
  int again = dup(fd);
  close(fd);
  char text[12] = "";
  lseek(again, 0, SEEK_SET);
  if (read(again, text, 11) != 11) return fail("read");
  fstat(again, &st);
  printf("%s%d\n", text, (int)st.st_nlink);
  return 0;
}

// Numbered records, each synced, and its number printed only after that.
static int record(const char *path, int count) {
  int fd = open(path, O_CREAT | O_WRONLY | O_APPEND, 0644);
  if (fd < 0) return fail("open");
  struct stat st;
  fstat(fd, &st);
  int from = st.st_size / 4096;
  int block[1024];
  for (int i = from; i < from + count; i++) {
    for (int j = 0; j < 1024; j++) block[j] = i;
    if (write(fd, block, sizeof block) != sizeof block) return fail("write");
    if (fsync(fd)) return fail("fsync");
    printf("%d\n", i + 1);
    fflush(stdout);
  }
  return 0;
}
// Every record is whole and in order. Prints how many there are.
static int verify(const char *path) {
  int fd = open(path, O_RDONLY);
  if (fd < 0) return puts("0"), 0;
  int block[1024];
  int count = 0;
  for (ssize_t n; (n = read(fd, block, sizeof block)) > 0; count++) {
    if (n != sizeof block) return printf("record %d has %zd bytes\n", count, n), 1;
    for (int j = 0; j < 1024; j++)
      if (block[j] != count) return printf("record %d has %d at %d\n", count, block[j], j), 1;
  }
  printf("%d\n", count);
  return 0;
}

// The last whole line of a file, which `record` writes to: how many records it knows to be saved.
static int said(const char *path) {
  FILE *file = fopen(path, "r");
  char line[32];
  int last = 0;
  while (file && fgets(line, sizeof line, file))
    if (strchr(line, '\n')) last = atoi(line);
  printf("%d\n", last);
  return 0;
}

// Write a file from its end to its beginning and read it back, all of it with calls that name the place. A system with
// less memory than that needs its disk for both.
enum { PLACED_STEP = 70000, PLACED_PIECE = 1 << 20 };
static unsigned char expected(size_t at) { return (unsigned char)(at * 31 + (at >> 12)); }
static int placed(const char *path, size_t bytes) {
  unsigned char *block = malloc(PLACED_PIECE);
  int fd = open(path, O_CREAT | O_TRUNC | O_RDWR, 0644);
  if (fd < 0 || !block) return fail("open");
  for (size_t step = (bytes + PLACED_STEP - 1) / PLACED_STEP; step-- > 0;) {
    size_t at = step * PLACED_STEP, length = bytes - at < PLACED_STEP ? bytes - at : PLACED_STEP;
    for (size_t i = 0; i < length; i++) block[i] = expected(at + i);
    if (pwrite(fd, block, length, at) != (ssize_t)length) return fail("pwrite");
  }
  for (size_t at = 0; at < bytes; at += PLACED_PIECE) {
    size_t length = bytes - at < PLACED_PIECE ? bytes - at : PLACED_PIECE;
    struct iovec parts[] = {{block, length / 3}, {block + length / 3, length - length / 3}};
    if (preadv(fd, parts, 2, at) != (ssize_t)length) return fail("preadv");
    for (size_t i = 0; i < length; i++)
      if (block[i] != expected(at + i)) return printf("byte %zu is %d\n", at + i, block[i]), 1;
  }
  if (pread(fd, block, 1, bytes) != 0 || lseek(fd, 0, SEEK_CUR) != 0) return puts("the end or the position is wrong"), 1;
  puts("right");
  return 0;
}

int main(int argc, char **argv) {
  const char *what = argc > 1 ? argv[1] : "";
  const char *path = argc > 2 ? argv[2] : "file";
  int count = argc > 3 ? atoi(argv[argc - 1]) : 100;
  if (!strcmp(what, "shared")) return shared(path, count);
  if (!strcmp(what, "readers")) return readers(path);
  if (!strcmp(what, "append")) return append(path, argc > 3 ? argv[3] : "x", count);
  if (!strcmp(what, "unlinked")) return unlinked(path);
  if (!strcmp(what, "record")) return record(path, count);
  if (!strcmp(what, "verify")) return verify(path);
  if (!strcmp(what, "said")) return said(path);
  if (!strcmp(what, "placed")) return placed(path, (size_t)count << 20);
  puts("files placed|shared|readers|append|unlinked|record|verify|said PATH [ARGS]");
  return 2;
}
