/*
 * What has no name of its own, such as a pipe, opened by the name of its descriptor. That makes a new open file, or says why there
 * can't be one.
 */
#include "common.h"
#include <pty.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/timerfd.h>
#include <sys/un.h>
#include "../../kernel/guests/terminals/inotify.h"

static const char *name_in(pid_t pid, int fd) {
  static char name[64];
  snprintf(name, sizeof name, "/proc/%d/fd/%d", (int)pid, fd);
  return name;
}
static const char *name_of(int fd) { return name_in(getpid(), fd); }
static int again(int fd, int flags) { return open(name_of(fd), flags | O_NOCTTY, 0644); }

static const struct {
  const char *name;
  int flags;
} WAYS[] = {
    {"r", O_RDONLY},
    {"w", O_WRONLY},
    {"trunc", O_WRONLY | O_TRUNC},
    {"creat", O_WRONLY | O_CREAT},
    {"excl", O_WRONLY | O_CREAT | O_EXCL},
    {"dir", O_RDONLY | O_DIRECTORY},
    {"nofollow", O_RDONLY | O_NOFOLLOW},
    {"path", O_PATH},
};
static void ways_into(const char *what, int fd) {
  need(fd, what);
  printf("%s:", what);
  for (size_t at = 0; at < sizeof WAYS / sizeof *WAYS; at++) {
    int new = again(fd, WAYS[at].flags);
    printf(" %s %s", WAYS[at].name, said(new));
    if (new >= 0) close(new);
  }
  printf("\n");
}
static void ways(void) {
  int ends[2], pair[2], master, slave;
  sigset_t none;
  sigemptyset(&none);
  need(pipe(ends), "pipe");
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  need(openpty(&master, &slave, NULL, NULL, NULL), "openpty");
  ways_into("a pipe's end to read", ends[0]);
  ways_into("a pipe's end to write", ends[1]);
  ways_into("a socket", pair[0]);
  ways_into("a program's side of a terminal", slave);
  ways_into("the other side", master);
  ways_into("an eventfd", eventfd(0, 0));
  ways_into("a timer", timerfd_create(CLOCK_MONOTONIC, 0));
  ways_into("signals", signalfd(-1, &none, 0));
  ways_into("an epoll", epoll_create1(0));
  ways_into("an inotify", inotify_init1(0));
}
static void both_ways(void) {
  int ends[2];
  need(pipe(ends), "pipe");
  int both = again(ends[0], O_RDWR);
  say("a pipe for both", both);
  tell(both, 'x');
  printf("what it wrote: %c\n", hear(both));
}

static int has(int fd, int flag) { return (fcntl(fd, F_GETFL) & flag) != 0; }
static const char *read_now(int fd) {
  char one;
  ssize_t count = read(fd, &one, 1);
  return count < 0 ? error_name(errno) : count == 0 ? "the end" : "a byte";
}
/* The new end has flags of its own, and counts as an end. */
static void pipes(void) {
  int ends[2];
  signal(SIGPIPE, SIG_IGN);
  need(pipe(ends), "pipe");
  int writer = need(again(ends[0], O_WRONLY | O_NONBLOCK), "a writer from the reader");
  printf("nonblock: the new one %d, the old one %d\n", has(writer, O_NONBLOCK), has(ends[0], O_NONBLOCK));
  tell(writer, 'x');
  printf("what it wrote: %c\n", hear(ends[0]));
  need(fcntl(ends[0], F_SETFL, O_NONBLOCK), "fcntl");
  close(ends[1]);
  printf("with the new writer: %s\n", read_now(ends[0]));
  close(writer);
  printf("without: %s\n", read_now(ends[0]));
  writer = need(again(ends[0], O_WRONLY), "a writer where none was left");
  printf("with another one: %s\n", read_now(ends[0]));
  close(ends[0]);
  say("a write that nobody reads", write(writer, "x", 1));
  int reader = need(again(writer, O_RDONLY | O_NONBLOCK), "a reader where none was left");
  say("and with a reader", write(writer, "x", 1));
  printf("which has: %s\n", read_now(reader));
}
/* Somebody who has no descriptor for it. */
static void others(void) {
  int ends[2];
  need(pipe(ends), "pipe");
  pid_t parent = getpid(), child = checked(fork());
  if (child == 0) {
    int fd = ends[1];
    close(ends[0]);
    close(ends[1]);
    int writer = open(name_in(parent, fd), O_WRONLY);
    say("a pipe of the parent", writer);
    tell(writer, 'x');
    _exit(0);
  }
  printf("what comes: %c\n", hear(ends[0]));
  printf("the child %s\n", news_of(child, 0));
}
/* Through the program's side of a terminal a new one for the same terminal comes, and through the other side a new terminal. */
static void terminals(void) {
  int master, slave;
  need(openpty(&master, &slave, NULL, NULL, NULL), "openpty");
  int same = need(again(slave, O_RDWR | O_NONBLOCK), "the same terminal");
  printf("nonblock: the new one %d, the old one %d\n", has(same, O_NONBLOCK), has(slave, O_NONBLOCK));
  write(same, "x", 1);
  printf("what it wrote: %c\n", hear(master));
  int other = need(again(master, O_RDWR), "another terminal"), of_first = -1, of_other = -1;
  need(ioctl(master, TIOCGPTN, &of_first), "TIOCGPTN");
  need(ioctl(other, TIOCGPTN, &of_other), "TIOCGPTN");
  printf("another number: %d\n", of_first != of_other);
}

enum { MANY = 100000, SOME = 64 };
static void random_bytes(void) {
  static unsigned char bytes[MANY], last[SOME];
  static const char *const NAMES[] = {"/dev/random", "/dev/urandom"};
  for (int each = 0; each < 2; each++) {
    int fd = need(open(NAMES[each], O_RDWR), NAMES[each]);
    memset(bytes, 0, sizeof bytes);
    printf("%s: %zd bytes, ", NAMES[each], read(fd, bytes, sizeof bytes));
    int seen[256] = {0}, kinds = 0;
    for (int at = 0; at < MANY; at++) kinds += seen[bytes[at]]++ == 0;
    printf("each of the 256 is there: %d, ", kinds == 256);
    printf("the last are like the first: %d, ", memcmp(bytes, bytes + MANY - SOME, SOME) == 0);
    printf("at a place: %zd, ", pread(fd, last, SOME, 1000));
    printf("the same again: %d, ", memcmp(last, bytes + 1000, SOME) == 0);
    printf("none: %zd, written: %zd\n", read(fd, last, 0), write(fd, "abc", 3));
  }
}

static void modes(void) {
  int master, slave;
  struct stat file;
  need(openpty(&master, &slave, NULL, NULL, NULL), "openpty");
  say("a program's side", chmod(name_of(slave), 0600));
  need(fstat(slave, &file), "fstat");
  printf("its mode: %o\n", file.st_mode & 07777);
  say("the other side", chmod(name_of(master), 0600));
}
/* What else looks for a file by its name, and finds one that has only a name in /proc. */
static const char *connected(const char *path) {
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  int fd = need(socket(AF_UNIX, SOCK_STREAM, 0), "socket");
  strcpy(address.sun_path, path);
  const char *answer = said(connect(fd, (struct sockaddr *)&address, sizeof address));
  close(fd);
  return answer;
}
static void connects(void) {
  int ends[2], pair[2];
  need(pipe(ends), "pipe");
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  const char *const paths[] = {"/proc/self/status", "/proc/self/comm", strdup(name_of(ends[0])), strdup(name_of(pair[0]))};
  for (size_t at = 0; at < sizeof paths / sizeof *paths; at++)
    printf("%s\n", connected(paths[at]));
}
static void watches(void) {
  int ends[2], fd = need(inotify_init1(IN_NONBLOCK), "inotify_init1");
  struct inotify_event event;
  need(pipe(ends), "pipe");
  int first = need(inotify_add_watch(fd, "/proc/self/comm", IN_MODIFY), "a file");
  int second = need(inotify_add_watch(fd, name_of(ends[0]), IN_CREATE), "a pipe");
  say("a directory", inotify_add_watch(fd, "/proc/self", IN_CREATE | IN_ONLYDIR));
  say("a file for a directory", inotify_add_watch(fd, "/proc/self/comm", IN_CREATE | IN_ONLYDIR));
  printf("each has its own: %d\n", first != second);
  printf("the same again: %d\n", inotify_add_watch(fd, "/proc/self/comm", IN_CREATE) == first);
  printf("nothing yet: %s\n", said(read(fd, &event, sizeof event)));
  say("stop", inotify_rm_watch(fd, first));
  say("stop again", inotify_rm_watch(fd, first));
  need(read(fd, &event, sizeof event), "read");
  printf("which one ended: %d, %x\n", event.wd == first, event.mask);
}

static const struct scene SCENES[] = {
    {"ways", ways},     {"both-ways", both_ways}, {"pipes", pipes},
    {"others", others}, {"terminals", terminals}, {"random", random_bytes},
    {"connects", connects}, {"watches", watches}, {"modes", modes},
};
int main(int argc, char **argv) {
  (void)argc;
  begin();
  return PLAY(SCENES, argv[1]);
}
