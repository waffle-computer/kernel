// A read from a pipe goes on across writes until its buffer is full or the pipe is empty, with one
// reader, with two threads or two processes reading, and while a reader is blocked.
// The same program runs on Linux; both print pipe-reads.expected.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(expression)                                                        \
  do {                                                                           \
    if (!(expression)) {                                                         \
      printf("line %d: %s failed: errno %d\n", __LINE__, #expression, errno);    \
      exit(1);                                                                   \
    }                                                                            \
  } while (0)

enum { NUMBERS = 20000, READ_NUMBERS = 16, SLEEP_TIMEOUT_S = 60 };
enum { SEEN_BYTES = (NUMBERS + 7) / 8 };

struct tally {
  int fd;
  long numbers;
  long twice;
  long holes;
  unsigned char seen[SEEN_BYTES];
};

struct blocked {
  int fd;
  int got;
  atomic_int tid;
};

static char *self;

static void write_bytes(int fd, int count) {
  char bytes[64] = {0};
  CHECK(write(fd, bytes, count) == count);
}

static int read_bytes(int fd, int count) {
  char bytes[512];
  ssize_t got = read(fd, bytes, count);
  CHECK(got >= 0);
  return (int)got;
}

static void *blocked_read(void *argument) {
  struct blocked *blocked = argument;
  atomic_store(&blocked->tid, gettid());
  blocked->got = read_bytes(blocked->fd, 64);
  return NULL;
}

static char task_state(int tid) {
  char path[64], line[512];
  snprintf(path, sizeof path, "/proc/self/task/%d/stat", tid);
  FILE *file = fopen(path, "r");
  CHECK(file != NULL);
  CHECK(fgets(line, sizeof line, file) != NULL);
  CHECK(fclose(file) == 0);
  char *end = strrchr(line, ')');
  CHECK(end && end[1] == ' ' && end[2]);
  return end[2];
}

// Wait until the reader thread sleeps in its read, as the system reports it.
static void wait_until_asleep(struct blocked *blocked) {
  int tid;
  while (!(tid = atomic_load(&blocked->tid))) sched_yield();
  time_t deadline = time(NULL) + SLEEP_TIMEOUT_S;
  while (task_state(tid) != 'S') {
    CHECK(time(NULL) < deadline);
    sched_yield();
  }
}

// The child reads until the pipe ends and reports to `output`, or just exits if that is -1.
static pid_t spawn_reader(int input, int output) {
  char in[16], out[16];
  pid_t child;
  snprintf(in, sizeof in, "%d", input);
  snprintf(out, sizeof out, "%d", output);
  CHECK(posix_spawn(&child, self, NULL, NULL, (char *[]){self, in, out, NULL},
                    (char *[]){NULL}) == 0);
  return child;
}

static void join_child(pid_t child) {
  int status;
  CHECK(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
}

static void open_pipe(int ends[2], int relayed) {
  CHECK(pipe(ends) == 0);
  if (!relayed) return;
  // A child held this end too, so from now on more than one process has.
  CHECK(fcntl(ends[1], F_SETFD, FD_CLOEXEC) == 0);
  join_child(spawn_reader(ends[0], -1));
}

static void sizes(const char *name, int relayed) {
  int ends[2];
  open_pipe(ends, relayed);
  write_bytes(ends[1], 10);
  write_bytes(ends[1], 20);
  printf("%s: writes of 10 and 20, read %d\n", name, read_bytes(ends[0], 64));
  for (int index = 0; index < 300; index++) write_bytes(ends[1], 1);
  printf("%s: 300 writes of 1, read %d\n", name, read_bytes(ends[0], 512));

  struct blocked blocked = {.fd = ends[0]};
  pthread_t reader;
  CHECK(pthread_create(&reader, NULL, blocked_read, &blocked) == 0);
  wait_until_asleep(&blocked);
  write_bytes(ends[1], 10);
  CHECK(pthread_join(reader, NULL) == 0);
  printf("%s: a blocked read woke with %d\n", name, blocked.got);

  for (int index = 0; index < 3; index++) write_bytes(ends[1], 30);
  CHECK(close(ends[1]) == 0);
  int reads[4];
  for (int index = 0; index < 4; index++) reads[index] = read_bytes(ends[0], index ? 64 : 25);
  printf("%s: 90 bytes and a close, read %d, %d, %d, %d\n", name, reads[0], reads[1], reads[2],
         reads[3]);
  CHECK(close(ends[0]) == 0);
}

// An event loop that stops at the first partial read beside a hangup would lose the rest.
static void hangups(const char *name, int relayed) {
  int short_reads = 0, left = 200;
  int ends[2];
  open_pipe(ends, relayed);
  CHECK(fcntl(ends[0], F_SETFL, O_NONBLOCK) == 0);
  for (int index = 0; index < 10; index++) write_bytes(ends[1], 20);
  CHECK(close(ends[1]) == 0);
  for (;;) {
    char bytes[64];
    struct pollfd entry = {ends[0], POLLIN, 0};
    CHECK(poll(&entry, 1, -1) == 1);
    ssize_t got = read(ends[0], bytes, sizeof bytes);
    if (got < 0) {
      CHECK(errno == EAGAIN);
      continue;
    }
    if (got == 0) break;
    left -= (int)got;
    if (entry.revents & POLLHUP && got < (int)sizeof bytes && left > 0) short_reads++;
  }
  printf("%s: %d bytes left, %d short reads beside a hangup\n", name, left, short_reads);
  CHECK(close(ends[0]) == 0);
}

static void *count_numbers(void *argument) {
  struct tally *tally = argument;
  int numbers[READ_NUMBERS];
  for (;;) {
    ssize_t got = read(tally->fd, numbers, sizeof numbers);
    CHECK(got >= 0 && got % sizeof(int) == 0);
    if (got == 0) return NULL;
    int count = (int)(got / sizeof(int));
    for (int index = 0; index < count; index++) {
      int number = numbers[index];
      CHECK(number >= 0 && number < NUMBERS);
      unsigned char bit = 1u << (number % 8);
      tally->twice += (tally->seen[number / 8] & bit) != 0;
      tally->seen[number / 8] |= bit;
      tally->holes += index > 0 && numbers[index] != numbers[index - 1] + 1;
    }
    tally->numbers += count;
  }
}

// Writes of one to seven numbers, so reads and writes never line up.
static void write_numbers(int fd) {
  int numbers[7];
  for (int from = 0, size = 1; from < NUMBERS; from += size, size = size % 7 + 1) {
    if (size > NUMBERS - from) size = NUMBERS - from;
    for (int index = 0; index < size; index++) numbers[index] = from + index;
    CHECK(write(fd, numbers, size * sizeof(int)) == (ssize_t)(size * sizeof(int)));
  }
  CHECK(close(fd) == 0);
}

static void report(const char *name, const struct tally *one, const struct tally *two) {
  long missing = 0, twice = one->twice + two->twice;
  for (int number = 0; number < NUMBERS; number++) {
    unsigned char bit = 1u << (number % 8);
    int ones = (one->seen[number / 8] & bit) != 0, twos = (two->seen[number / 8] & bit) != 0;
    missing += !ones && !twos;
    twice += ones && twos;
  }
  printf("%s: %ld numbers, ", name, one->numbers + two->numbers);
  if (missing || twice) printf("%ld missing, %ld twice", missing, twice);
  else printf("each once");
  printf(", %ld holes\n", one->holes + two->holes);
}

static void two_threads(void) {
  int ends[2];
  pthread_t threads[2];
  CHECK(pipe(ends) == 0);
  struct tally tallies[2] = {{.fd = ends[0]}, {.fd = ends[0]}};
  for (int index = 0; index < 2; index++)
    CHECK(pthread_create(&threads[index], NULL, count_numbers, &tallies[index]) == 0);
  write_numbers(ends[1]);
  for (int index = 0; index < 2; index++) CHECK(pthread_join(threads[index], NULL) == 0);
  report("two threads", &tallies[0], &tallies[1]);
  CHECK(close(ends[0]) == 0);
}

static void two_processes(void) {
  int ends[2], answer[2];
  pthread_t reader;
  struct tally theirs;
  CHECK(pipe(ends) == 0 && pipe(answer) == 0);
  CHECK(fcntl(ends[1], F_SETFD, FD_CLOEXEC) == 0 && fcntl(answer[0], F_SETFD, FD_CLOEXEC) == 0);
  struct tally ours = {.fd = ends[0]};
  pid_t child = spawn_reader(ends[0], answer[1]);
  CHECK(close(answer[1]) == 0);
  CHECK(pthread_create(&reader, NULL, count_numbers, &ours) == 0);
  write_numbers(ends[1]);
  CHECK(pthread_join(reader, NULL) == 0);
  CHECK(read(answer[0], &theirs, sizeof theirs) == sizeof theirs);
  join_child(child);
  report("two processes", &ours, &theirs);
  CHECK(close(ends[0]) == 0 && close(answer[0]) == 0);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 256);
  self = argv[0];
  if (argc > 2) {
    struct tally tally = {.fd = atoi(argv[1])};
    int answer = atoi(argv[2]);
    if (answer < 0) return 0;
    count_numbers(&tally);
    CHECK(write(answer, &tally, sizeof tally) == sizeof tally);
    return 0;
  }
  sizes("one process", 0);
  sizes("shared end", 1);
  hangups("one process", 0);
  hangups("shared end", 1);
  two_threads();
  two_processes();
  return 0;
}
