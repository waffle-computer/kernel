/* A writer crosses the same ring many times in one call. Check every byte,
   including the first and last partial blocks, in a separate process. */
#include <stdio.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

enum { KIB = 1024, MIB = KIB * KIB };
static unsigned char data[MIB];
static const size_t sizes[] = {1, 4 * KIB, 16 * KIB, 64 * KIB, MIB, 16 * KIB + 1};

static unsigned char pattern(size_t at) {
  return (unsigned char)(at * 43 + (at >> 8) + (at >> 16) + 1);
}

static int send_blocks(int fd) {
  size_t offset = 0;
  for (size_t i = 0; i < sizeof sizes / sizeof sizes[0]; ++i) {
    size_t size = sizes[i];
    for (size_t j = 0; j < size; ++j) data[j] = pattern(offset + j);
    if (write(fd, data, size) != (ssize_t)size) return 1;
    offset += size;
  }
  return 0;
}

static int matches(size_t offset, size_t length) {
  for (size_t i = 0; i < length; ++i)
    if (data[i] != pattern(offset + i)) return 0;
  return 1;
}

static int receive_blocks(int fd) {
  size_t offset = 0;
  for (size_t i = 0; i < sizeof sizes / sizeof sizes[0]; ++i) {
    size_t left = sizes[i];
    while (left) {
      ssize_t n = read(fd, data, left);
      if (n <= 0 || !matches(offset, (size_t)n)) return 1;
      offset += n;
      left -= n;
    }
  }
  return read(fd, data, 1) != 0;
}

static int check(int ends[2]) {
  pid_t child = fork();
  if (child < 0) return 1;
  if (!child) {
    close(ends[0]);
    _exit(send_blocks(ends[1]));
  }
  close(ends[1]);
  int failed = receive_blocks(ends[0]);
  close(ends[0]);
  int status;
  return waitpid(child, &status, 0) != child || status != 0 || failed;
}

int main(void) {
  int ends[2];
  if (pipe(ends) || check(ends)) return 1;
  if (socketpair(AF_UNIX, SOCK_STREAM, 0, ends) || check(ends)) return 1;
  puts("All bytes arrived in order.");
  return 0;
}
