/* As many connections, pipes and descriptors as a server has. The same program runs on Linux: cc many.c && ./a.out */
#include "test.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/epoll.h>
#include <sys/resource.h>
#include <sys/socket.h>

enum { BIG = 65536, SMALL = 4096 };
static char out[BIG], in[BIG + 1];
/* What is at `at` in stream number `stream`. */
static char letter(int stream, long at) { return (char)(stream * 31 + at * 7 + (at >> 8)); }
static void pattern(int stream, long at, long length) { for (long i = 0; i < length; i++) out[i] = letter(stream, at + i); }
static long differs(int stream, long at, long length) {
  for (long i = 0; i < length; i++) if (in[i] != letter(stream, at + i)) return i;
  return -1;
}

static struct sockaddr_in local(int port) {
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(port)};
  to.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  return to;
}
static int listener(int *port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in at = local(0);
  socklen_t length = sizeof at;
  IS(bind(fd, (struct sockaddr *)&at, sizeof at), 0);
  IS(listen(fd, 512), 0);
  IS(getsockname(fd, (struct sockaddr *)&at, &length), 0);
  *port = ntohs(at.sin_port);
  return fd;
}
static int join(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in to = local(port);
  if (connect(fd, (struct sockaddr *)&to, sizeof to) == 0) return fd;
  failed++;
  printf("BAD connect: %s\n", strerror(errno));
  return -1;
}
/* All of `length` bytes, or fewer at the end. */
static long all(int fd, char *to, long length) {
  long done = 0;
  for (long n; done < length && (n = read(fd, to + done, length - done)) > 0;) done += n;
  return done;
}

/* A client that has them all open at once, and says something on each, in another order than it opened them. */
static void client(int port, int count) {
  static int fds[1024];
  char said[32], heard[32];
  for (int i = 0; i < count; i++) fds[i] = join(port);
  for (int i = count - 1; i >= 0; i--) write(fds[i], said, sprintf(said, "from %05d", i));
  for (int i = 0; i < count; i++) {
    sprintf(said, "from %05d", i);
    if (all(fds[i], heard, 10) != 10 || memcmp(said, heard, 10)) failed++, printf("BAD connection %d\n", i);
  }
  for (int i = 0; i < count; i++) close(fds[i]);
}
static void connections(int count) {
  int port, ended = 0, most = 0, there = 0;
  int at = listener(&port), epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN, .data.fd = at}, ready[64];
  IS(epoll_ctl(epoll, EPOLL_CTL_ADD, at, &event), 0);
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) client(port, count), fflush(stdout), _exit(failed);
  while (ended < count) {
    int found = epoll_wait(epoll, ready, 64, 10000);
    if (found <= 0) break;
    for (int i = 0; i < found; i++) {
      int fd = ready[i].data.fd;
      if (fd == at) {
        fd = accept(at, 0, 0);
        event = (struct epoll_event){.events = EPOLLIN, .data.fd = fd};
        if (fd < 0 || epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event)) failed++, printf("BAD accept: %s\n", strerror(errno));
        if (++there > most) most = there;
        continue;
      }
      long n = read(fd, in, BIG);
      if (n > 0 && write(fd, in, n) == n) continue;
      close(fd);
      there--;
      ended++;
    }
  }
  IS(ended, count);
  IS(most, count);
  int status = -1;
  IS(waitpid(pid, &status, 0), pid);
  IS(status, 0);
  close(epoll);
  close(at);
}

/* Each pipe takes something, however many are full, and nothing gets lost. */
static void full(int count) {
  static int pipes[256][2];
  static long held[256];
  for (int i = 0; i < count; i++) {
    IS(pipe(pipes[i]), 0);
    unblocking(pipes[i][1]);
    for (long n; pattern(i, held[i], BIG), (n = write(pipes[i][1], out, BIG)) > 0;) held[i] += n;
    int why = errno;
    IS(why, EAGAIN);
    if (held[i] < SMALL) failed++, printf("BAD pipe %d took %ld\n", i, held[i]);
    struct pollfd one = {pipes[i][1], POLLOUT, 0};
    IS(poll(&one, 1, 0), 0);
  }
  /* Whoever has nothing to do with it goes on. */
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) execv("/bin/sh", (char *[]){"sh", "-c", "test \"$(echo it works | cat)\" = 'it works'", 0}), _exit(9);
  int status = -1;
  IS(waitpid(pid, &status, 0), pid);
  IS(status, 0);
  for (int turn = 0; turn < 2; turn++)
    for (int i = turn; i < count; i += 2) {
      long n = all(pipes[i][0], in, held[i]);
      IS(n, held[i]);
      IS(differs(i, 0, n), -1);
      struct pollfd one = {pipes[i][1], POLLOUT, 0};
      IS(poll(&one, 1, 0), 1);
    }
  /* They are empty now, so one that needs room finds it. */
  for (int i = count - 3; i < count; i++) {
    pattern(i, 0, BIG);
    IS(write(pipes[i][1], out, BIG), BIG);
    IS(all(pipes[i][0], in, BIG), BIG);
    IS(differs(i, 0, BIG), -1);
  }
  for (int i = 0; i < count; i++) close(pipes[i][0]), close(pipes[i][1]);
}
/* Pieces of every size, so that a pipe grows with its bytes at any place. */
static void pieces(int rounds) {
  unsigned seed = 7;
  for (int round = 0; round < rounds; round++) {
    int ends[2];
    long written = 0, seen = 0;
    IS(pipe(ends), 0);
    unblocking(ends[0]), unblocking(ends[1]);
    for (int i = 0; i < 40; i++) {
      seed = seed * 1103515245 + 12345;
      long size = (seed >> 8) % (i % 8 == 7 ? 30000 : 3000);
      if (seed & (1 << 30)) {
        pattern(round, written, size);
        long n = write(ends[1], out, size);
        if (n > 0) written += n;
        continue;
      }
      long n = read(ends[0], in, size);
      if (n <= 0) continue;
      if (differs(round, seen, n) >= 0) failed++, printf("BAD round %d at %ld\n", round, seen);
      seen += n;
    }
    close(ends[1]);
    for (long n; (n = read(ends[0], in, BIG)) > 0; seen += n) IS(differs(round, seen, n), -1);
    IS(seen, written);
    close(ends[0]);
  }
}
static void descriptors(void) {
  struct rlimit limit;
  IS(getrlimit(RLIMIT_NOFILE, &limit), 0);
  IS(limit.rlim_cur >= 1024, 1);
  limit.rlim_cur = 1024;
  setrlimit(RLIMIT_NOFILE, &limit);
  static int fds[1024];
  int count = 0;
  while ((fds[count] = dup(1)) >= 0) count++;
  int why = errno;
  IS(why, EMFILE);
  IS(fds[count - 1], 1023);
  fflush(stdout);
  pid_t pid = fork();
  if (pid == 0) _exit(write(1023, "", 0) != 0 || close(1000) || dup(1) != 1000);
  int status = -1;
  IS(waitpid(pid, &status, 0), pid);
  IS(status, 0);
  IS(write(1000, "", 0), 0);
  while (count > 0) close(fds[--count]);
}

/* Opens this many connections, says a little on each, and stays until its input ends. For looking at how much they take. */
static void hold(int count, int bytes) {
  static int pairs[512][2];
  int port, at = listener(&port);
  for (int i = 0; i < count; i++) {
    pairs[i][0] = join(port);
    pairs[i][1] = accept(at, 0, 0);
    if (write(pairs[i][0], out, bytes) != bytes || all(pairs[i][1], in, bytes) != bytes) failed++;
    if (write(pairs[i][1], out, bytes) != bytes || all(pairs[i][0], in, bytes) != bytes) failed++;
  }
  printf("%d connections: %s\n", count, failed ? "bad" : "open");
  fflush(stdout);
  while (read(0, in, BIG) > 0);
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc > 2 && !strcmp(argv[1], "hold")) return hold(atoi(argv[2]), argc > 3 ? atoi(argv[3]) : 100), failed;
  connections(200);
  full(120);
  pieces(200);
  descriptors();
  return finish("many");
}
