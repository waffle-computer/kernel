/* Descriptors that stand for a process, as `pidfd_open` makes them. */
#include "common.h"
#include <sys/epoll.h>
#include <sys/syscall.h>

#ifdef __wasm__
__attribute__((import_module("runtime_proc"), import_name("pidfd_open"))) int32_t raw_pidfd(int32_t, int32_t);
static int pidfd(pid_t pid, int flags) {
  int result = raw_pidfd(pid, flags & O_NONBLOCK ? 2 : flags);
  if (result >= 0) return result;
  errno = -result;
  return -1;
}
#else
static int pidfd(pid_t pid, int flags) { return syscall(SYS_pidfd_open, pid, flags); }
#endif

/* A child that ends with this status when it hears something, or when nobody can tell it anything any more. */
static int go[2];
static pid_t child_with(int status) {
  pid_t child = checked(fork());
  if (child != 0) return child;
  close(go[1]);
  hear(go[0]);
  _exit(status);
}
static const char *shows(int fd, int ms) {
  int events = ready(fd, POLLIN | POLLOUT, ms);
  if (events == 0) return "nothing";
  if (events == POLLIN) return "in";
  return events == (POLLIN | POLLHUP) ? "in and hup" : "something else";
}

static void life(void) {
  sure(pipe(go), "pipe");
  pid_t child = child_with(3);
  int fd = sure(pidfd(child, 0), "pidfd_open"), other = sure(pidfd(getpid(), O_NONBLOCK), "pidfd_open");
  printf("it runs: %s\n", shows(fd, 0));
  printf("read %s, write %s\n", take(fd), put(fd, "x"));
  tell(go[1], 'g');
  printf("it ends: %s\n", shows(fd, PATIENCE_MS));
  printf("%s\n", news_of(child));
  printf("then: %s\n", shows(fd, 0));
  printf("again: %s\n", pidfd(child, 0) < 0 ? error_name(errno) : "there");
  printf("this one: %s\n", shows(other, 0));
}

static void refused(void) {
  const pid_t nobody[] = {0, -1};
  for (size_t at = 0; at < 2; at++)
    printf("process %d: %s\n", nobody[at], pidfd(nobody[at], 0) < 0 ? error_name(errno) : "there");
  printf("another flag: %s\n", pidfd(getpid(), 1) < 0 ? error_name(errno) : "there");
}

/* As a loop does that starts programs and has no threads. The last child ends first. */
static void many(void) {
  enum { MANY = 5 };
  pid_t children[MANY];
  int files[MANY], ends[MANY];
  int events = sure(epoll_create1(0), "epoll_create1");
  for (int at = 0; at < MANY; at++) {
    sure(pipe(go), "pipe");
    children[at] = child_with(at + 1);
    close(go[0]);
    ends[at] = go[1];
    files[at] = sure(pidfd(children[at], 0), "pidfd_open");
    struct epoll_event event = {.events = EPOLLIN, .data.u32 = at};
    sure(epoll_ctl(events, EPOLL_CTL_ADD, files[at], &event), "epoll_ctl");
  }
  for (int at = MANY - 1; at >= 0; at--) {
    struct epoll_event event;
    tell(ends[at], 'g');
    int count = epoll_wait(events, &event, 1, PATIENCE_MS);
    printf("%d: child %d ", count, (int)event.data.u32);
    printf("%s\n", news_of(children[event.data.u32]));
    close(files[event.data.u32]);
  }
  struct epoll_event event;
  printf("nothing is left: %d\n", epoll_wait(events, &event, 1, 0));
}

/* A sister has the descriptor from its parent, and waits for a process that isn't its child. */
static void sister(void) {
  sure(pipe(go), "pipe");
  int fd = sure(pidfd(child_with(0), 0), "pidfd_open");
  pid_t waiter = checked(fork());
  if (waiter == 0) _exit(strcmp(shows(fd, PATIENCE_MS), "in") == 0 ? 7 : 1);
  rest(AT_REST_MS);
  tell(go[1], 'g');
  printf("the sister: %s\n", news_of(waiter));
}

/* The program that an `exec` starts doesn't get the descriptor. */
static void after_exec(void) {
  char number[12];
  snprintf(number, sizeof number, "%d", sure(pidfd(getpid(), 0), "pidfd_open"));
  char *arguments[] = {"process-files", "is-open", number, NULL};
  execv(path_of("process-files"), arguments);
  give_up("execv");
}

static const struct scene scenes[] = {
    {"life", life}, {"refused", refused}, {"many", many}, {"sister", sister}, {"after-exec", after_exec},
};
int main(int count, char **arguments) {
  begin();
  if (count != 3) return PLAY(scenes, arguments[1]);
  printf("it is %s\n", fcntl(atoi(arguments[2]), F_GETFD) < 0 ? error_name(errno) : "open");
  return 0;
}
