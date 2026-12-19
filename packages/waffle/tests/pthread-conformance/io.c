#define _GNU_SOURCE
#include "fixture.h"
#include <fcntl.h>

static int channel[2];
enum { chunks = 128, width = 1024 };

static void *produce(void *unused) {
  unsigned char block[width];
  for (int i = 0; i < chunks; i++) {
    memset(block, i, sizeof block);
    REQUIRE(write(channel[1], block, sizeof block) == sizeof block);
  }
  REQUIRE(close(channel[1]) == 0);
  return unused;
}

static void pipeline(void) {
  REQUIRE(pipe(channel) == 0);
  pthread_t producer = start(produce, NULL);
  unsigned char buf[713];
  int total = 0;
  ssize_t n;
  while ((n = read(channel[0], buf, sizeof buf)) > 0) {
    for (int i = 0; i < n; i++) REQUIRE(buf[i] == total++ / width);
  }
  REQUIRE(n == 0 && total == chunks * width);
  REQUIRE(close(channel[0]) == 0);
  join(producer);
  say("pipe %d bytes then EOF\n", total);
}

enum { leavers = 24 };

static void *open_and_leave(void *arg) {
  int *ends = arg;
  REQUIRE(pipe(ends) == 0);
  REQUIRE(write(ends[1], "ready", 5) == 5);
  return NULL;
}

static void *close_and_leave(void *arg) {
  REQUIRE(close(*(int *)arg) == 0);
  return NULL;
}

// Each thread returns right after its last pipe call, so what it just opened or closed must
// outlive it.
static void leave(void) {
  for (int i = 0; i < leavers; i++) {
    int ends[2];
    join(start(open_and_leave, ends));
    pthread_t closer = start(close_and_leave, &ends[1]);
    char bytes[8];
    REQUIRE(read(ends[0], bytes, sizeof bytes) == 5 && !memcmp(bytes, "ready", 5));
    REQUIRE(read(ends[0], bytes, sizeof bytes) == 0);
    join(closer);
    REQUIRE(close(ends[0]) == 0);
  }
  say("%d pipes outlived the threads that opened and closed them\n", leavers);
}

static pthread_barrier_t barrier;
static int shared, replacement;

static void meet(void) {
  int result = pthread_barrier_wait(&barrier);
  REQUIRE(result == 0 || result == PTHREAD_BARRIER_SERIAL_THREAD);
}

static int flags(int fd) {
  int result = fcntl(fd, F_GETFL);
  REQUIRE(result >= 0);
  return result;
}

static void *pipe_peer(void *unused) {
  meet();
  REQUIRE(!(flags(channel[0]) & O_NONBLOCK));
  meet();
  meet();
  REQUIRE(flags(channel[0]) & O_NONBLOCK);
  REQUIRE(!(flags(channel[1]) & O_NONBLOCK));
  char byte;
  REQUIRE(read(channel[0], &byte, 1) == -1 && errno == EAGAIN);
  REQUIRE(fcntl(channel[0], F_SETFL, flags(channel[0]) & ~O_NONBLOCK) == 0);
  REQUIRE(fcntl(channel[1], F_SETFL, flags(channel[1]) | O_NONBLOCK) == 0);
  REQUIRE(write(channel[1], "x", 1) == 1);
  return unused;
}

static void pipe_nonblock(void) {
  REQUIRE(pthread_barrier_init(&barrier, NULL, 2) == 0);
  pthread_t peer = start(pipe_peer, NULL);
  REQUIRE(pipe(channel) == 0);
  meet();
  meet();
  int alias = dup(channel[0]);
  REQUIRE(alias >= 0);
  REQUIRE(fcntl(alias, F_SETFL, flags(alias) | O_NONBLOCK) == 0);
  meet();
  join(peer);
  REQUIRE(!(flags(alias) & O_NONBLOCK));
  REQUIRE(flags(channel[1]) & O_NONBLOCK);
  char byte;
  REQUIRE(read(alias, &byte, 1) == 1 && byte == 'x');
  REQUIRE(close(alias) == 0);
  REQUIRE(close(channel[0]) == 0 && close(channel[1]) == 0);
  REQUIRE(pthread_barrier_destroy(&barrier) == 0);
  say("empty read EAGAIN, peer swapped flags and sent %c\n", byte);
}

static void fill_pipe(void) {
  char block[4096] = {0};
  ssize_t n;
  while ((n = write(channel[1], block, sizeof block)) > 0) {}
  REQUIRE(n == -1 && errno == EAGAIN);
}

static void pipe_flags(void) {
  static const int requested[] = {0, O_CLOEXEC, O_NONBLOCK, O_CLOEXEC | O_NONBLOCK};
  for (size_t i = 0; i < sizeof requested / sizeof *requested; i++) {
    REQUIRE(pipe2(channel, requested[i]) == 0);
    for (int end = 0; end < 2; end++)
      say("cloexec %d nonblock %d\n", !!(fcntl(channel[end], F_GETFD) & FD_CLOEXEC),
          !!(flags(channel[end]) & O_NONBLOCK));
    if (requested[i] & O_NONBLOCK) {
      char byte;
      REQUIRE(read(channel[0], &byte, 1) == -1 && errno == EAGAIN);
      fill_pipe();
      say("empty read and full write EAGAIN\n");
    }
    REQUIRE(close(channel[0]) == 0 && close(channel[1]) == 0);
  }
  channel[0] = channel[1] = -1;
  REQUIRE(pipe2(channel, O_APPEND) == -1 && errno == EINVAL);
  say("unknown flag EINVAL, descriptors untouched %d\n", channel[0] == -1 && channel[1] == -1);
}

static void *replace(void *unused) {
  meet();
  REQUIRE(dup2(replacement, shared) == shared);
  REQUIRE(close(replacement) == 0);
  meet();
  meet();
  REQUIRE(close(shared) == 0);
  meet();
  return unused;
}

static int file(const char *path) {
  int fd = open(path, O_CREAT | O_TRUNC | O_RDWR, 0600);
  REQUIRE(fd >= 0);
  return fd;
}

static void replace_during_reads(void) {
  shared = file("old");
  replacement = file("new");
  REQUIRE(pwrite(shared, "aa", 2, 0) == 2);
  REQUIRE(pwrite(replacement, "bbb", 3, 0) == 3);
  REQUIRE(pthread_barrier_init(&barrier, NULL, 2) == 0);
  pthread_t other = start(replace, NULL);
  char byte;
  REQUIRE(read(shared, &byte, 1) == 1 && byte == 'a');
  // The racing read can use either description. The next must see the replacement.
  meet();
  REQUIRE(read(shared, &byte, 1) == 1 && (byte == 'a' || byte == 'b'));
  meet();
  REQUIRE(read(shared, &byte, 1) == 1 && byte == 'b');
  meet();
  ssize_t n = read(shared, &byte, 1);
  REQUIRE((n == 1 && byte == 'b') || (n == -1 && errno == EBADF));
  meet();
  REQUIRE(read(shared, &byte, 1) == -1 && errno == EBADF);
  join(other);
  REQUIRE(pthread_barrier_destroy(&barrier) == 0);
  say("old replacement EBADF\n");
}

enum { writers = 3, rounds = 32 };
static int ids[writers];

static void *offsets(void *arg) {
  int id = *(int *)arg;
  int own = open("data", O_RDWR);
  REQUIRE(own >= 0 && own != shared);
  meet();
  for (int i = 0; i < rounds; i++) {
    off_t at = i * writers + id;
    char value = 'A' + id, readback;
    int output = i % 2 ? own : shared;
    int input = i % 2 ? shared : own;
    REQUIRE(pwrite(output, &value, 1, at) == 1);
    REQUIRE(pread(input, &readback, 1, at) == 1 && readback == value);
  }
  REQUIRE(lseek(own, 0, SEEK_CUR) == 0);
  REQUIRE(close(own) == 0);
  return NULL;
}

static void *append(void *arg) {
  int id = *(int *)arg;
  int fd = open("data", O_WRONLY | O_APPEND);
  REQUIRE(fd >= 0);
  meet();
  for (int i = 0; i < rounds; i++) {
    unsigned char record[] = {id, i, id, i};
    REQUIRE(write(fd, record, sizeof record) == sizeof record);
  }
  REQUIRE(close(fd) == 0);
  return NULL;
}

static void check_records(void) {
  int seen[writers][rounds] = {0};
  unsigned char record[4];
  for (int i = 0; i < writers * rounds; i++) {
    REQUIRE(read(shared, record, sizeof record) == sizeof record);
    int id = record[0], seq = record[1];
    REQUIRE(id < writers && seq < rounds && id == record[2] && seq == record[3]);
    REQUIRE(!seen[id][seq]);
    seen[id][seq] = 1;
  }
  REQUIRE(read(shared, record, sizeof record) == 0);
  say("append %d unique records\n", writers * rounds);
}

static void concurrent_files(int appending) {
  pthread_t threads[writers];
  shared = file("data");
  REQUIRE(pthread_barrier_init(&barrier, NULL, writers) == 0);
  for (int i = 0; i < writers; i++) {
    ids[i] = i;
    threads[i] = start(appending ? append : offsets, &ids[i]);
  }
  for (int i = 0; i < writers; i++) join(threads[i]);
  REQUIRE(pthread_barrier_destroy(&barrier) == 0);
  REQUIRE(lseek(shared, 0, SEEK_CUR) == 0);
  if (appending) check_records();
  else {
    char bytes[writers * rounds + 1] = {0};
    REQUIRE(read(shared, bytes, sizeof bytes) == writers * rounds);
    say("%s\n", bytes);
  }
  REQUIRE(close(shared) == 0);
}

int main(int argc, char **argv) {
  REQUIRE(argc == 2);
  if (!strcmp(argv[1], "pipe")) pipeline();
  else if (!strcmp(argv[1], "leave") || !strcmp(argv[1], "busy-page")) leave();
  else if (!strcmp(argv[1], "nonblock")) pipe_nonblock();
  else if (!strcmp(argv[1], "pipe2")) pipe_flags();
  else if (!strcmp(argv[1], "replace")) replace_during_reads();
  else if (!strcmp(argv[1], "offsets")) concurrent_files(0);
  else if (!strcmp(argv[1], "append")) concurrent_files(1);
  else return 2;
  return 0;
}
