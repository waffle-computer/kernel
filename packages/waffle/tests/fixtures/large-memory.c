// A threaded guest linked with 1 GiB of initial memory and a 3.75 GiB maximum. It grows its
// heap past 2 GiB, then runs file, pipe, randomness, cwd and thread work through buffers that
// lie above 2 GiB, where a guest address no longer fits in a signed 32-bit integer.
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <unistd.h>

#define HIGH_ADDRESS 0x80000000u
// Wherever the heap starts in the first GiB, a 2.25 GiB block ends past 2 GiB.
#define BLOCK_BYTES (2304u << 20)
#define SCRATCH_BYTES (64u << 10)
#define FIRST "hello "
#define SECOND "above 2 GiB\n"
#define PWRITE_OFFSET 100
#define THREAD_PATTERN 0x5a

struct scratch {
  struct iovec iov[2];
  char path[64];
  char first[16];
  char second[16];
  char readback[64];
  unsigned char random[64];
  char cwd[256];
  int pipe_fds[2];
  struct stat stat;
  unsigned char thread_bytes[256];
};

static int fail(const char *what) {
  fprintf(stderr, "large-memory: %s failed: %s\n", what, strerror(errno));
  return 1;
}

static void *thread_main(void *arg) {
  struct scratch *high = arg;
  memset(high->thread_bytes, THREAD_PATTERN, sizeof high->thread_bytes);
  return high;
}

static int file_io(struct scratch *high) {
  int fd = open(high->path, O_CREAT | O_RDWR | O_TRUNC, 0644);
  if (fd < 0) return fail("open");
  high->iov[0] = (struct iovec){high->first, strlen(FIRST)};
  high->iov[1] = (struct iovec){high->second, strlen(SECOND)};
  size_t total = strlen(FIRST) + strlen(SECOND);
  if (writev(fd, high->iov, 2) != (ssize_t)total) return fail("writev");
  if (lseek(fd, 0, SEEK_SET) != 0) return fail("lseek");
  high->iov[0] = (struct iovec){high->readback, sizeof high->readback};
  if (readv(fd, high->iov, 1) != (ssize_t)total) return fail("readv");
  if (memcmp(high->readback + strlen(FIRST), SECOND, strlen(SECOND)) != 0) return fail("readv data");
  if (pwrite(fd, high->second, strlen(SECOND), PWRITE_OFFSET) != (ssize_t)strlen(SECOND))
    return fail("pwrite");
  memset(high->readback, 0, sizeof high->readback);
  if (pread(fd, high->readback, strlen(SECOND), PWRITE_OFFSET) != (ssize_t)strlen(SECOND))
    return fail("pread");
  if (memcmp(high->readback, SECOND, strlen(SECOND)) != 0) return fail("pread data");
  if (fstat(fd, &high->stat) != 0) return fail("fstat");
  if (high->stat.st_size != PWRITE_OFFSET + (off_t)strlen(SECOND)) return fail("fstat size");
  if (close(fd) != 0) return fail("close");
  return 0;
}

static int pipe_io(struct scratch *high) {
  if (pipe(high->pipe_fds) != 0) return fail("pipe");
  if (write(high->pipe_fds[1], high->first, strlen(FIRST)) != (ssize_t)strlen(FIRST))
    return fail("pipe write");
  memset(high->readback, 0, sizeof high->readback);
  if (read(high->pipe_fds[0], high->readback, sizeof high->readback) != (ssize_t)strlen(FIRST))
    return fail("pipe read");
  if (memcmp(high->readback, FIRST, strlen(FIRST)) != 0) return fail("pipe data");
  return 0;
}

int main(void) {
  char *block = malloc(BLOCK_BYTES);
  if (!block) return fail("malloc");
  struct scratch *high = (struct scratch *)(block + BLOCK_BYTES - SCRATCH_BYTES);
  if ((uintptr_t)high < HIGH_ADDRESS) {
    fprintf(stderr, "large-memory: scratch at %#lx is below 2 GiB\n", (unsigned long)(uintptr_t)high);
    return 1;
  }
  strcpy(high->path, "/tmp/large-memory.txt");
  strcpy(high->first, FIRST);
  strcpy(high->second, SECOND);
  if (file_io(high) || pipe_io(high)) return 1;
  if (getentropy(high->random, sizeof high->random) != 0) return fail("getentropy");
  if (!getcwd(high->cwd, sizeof high->cwd)) return fail("getcwd");
  pthread_t thread;
  void *joined = NULL;
  if ((errno = pthread_create(&thread, NULL, thread_main, high)) != 0) return fail("pthread_create");
  if ((errno = pthread_join(thread, &joined)) != 0) return fail("pthread_join");
  if (joined != high || high->thread_bytes[sizeof high->thread_bytes - 1] != THREAD_PATTERN)
    return fail("thread write");
  printf("LARGE_MEMORY_OK\n");
  return 0;
}
