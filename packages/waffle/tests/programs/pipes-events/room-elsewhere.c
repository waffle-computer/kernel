/* Room in a full pipe that nobody reads. Waffle gives pipes more than 4 KiB only while it has blocks left, so here the last one is full
 * early. It has room again when another process doesn't need its pipes any more. */
#include "common.h"
#include <sys/epoll.h>

enum { OTHERS = 120, MUCH = 5000 };
static const char bytes[MUCH];

/* As much as goes in at once. */
static void fill(int fd) {
  waits(fd, 0);
  sure(write(fd, bytes, sizeof bytes), "write");
  waits(fd, 1);
}
static void empty(int fd) {
  static char page[MUCH];
  waits(fd, 0);
  while (read(fd, page, sizeof page) > 0) continue;
}

static void close_all(int pipes[][2]) {
  for (int at = 0; at < OTHERS; at++) close(pipes[at][0]), close(pipes[at][1]);
}
static void read_all(int pipes[][2]) {
  for (int at = 0; at < OTHERS; at++) empty(pipes[at][0]);
}
static void end(int pipes[][2]) {
  (void)pipes;
  _exit(0);
}
/* Has all the other pipes, and lets go of them when it hears of it. */
static void hold(int line, int up, void (*let_go)(int[][2])) {
  static int pipes[OTHERS][2];
  for (int at = 0; at < OTHERS; at++) {
    sure(pipe(pipes[at]), "pipe");
    fill(pipes[at][1]);
  }
  tell(up, 'r');
  hear(line);
  let_go(pipes);
  hear(line);
  _exit(0);
}

static void by_write(int fd) { sure(write(fd, "x", 1), "write"); }
static void by_poll(int fd) {
  struct pollfd wait = {fd, POLLOUT, 0};
  sure(poll(&wait, 1, -1), "poll");
}
static void by_epoll(int fd) {
  struct epoll_event event = {.events = EPOLLOUT | EPOLLET};
  const int epoll = sure(epoll_create1(0), "epoll_create1");
  sure(epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event), "epoll_ctl");
  sure(epoll_wait(epoll, &event, 1, -1), "epoll_wait");
}

static const char *room(void (*let_go)(int[][2]), void (*waits_for_room)(int)) {
  int line[2], up[2], last[2];
  sure(pipe(line), "pipe"), sure(pipe(up), "pipe");
  const pid_t holder = checked(fork());
  if (holder == 0) {
    close(line[1]);
    hold(line[0], up[1], let_go);
  }
  hear(up[0]);
  sure(pipe(last), "pipe");
  fill(last[1]);
  const pid_t child = checked(fork());
  if (child == 0) {
    close(line[1]);
    waits_for_room(last[1]);
    tell(up[1], 'w');
    _exit(0);
  }
  rest(AT_REST_MS);
  tell(line[1], 'g');
  const char *news = news_when_woken(child, up[0]);
  close(line[1]);
  sure(waitpid(holder, NULL, 0), "waitpid");
  close(line[0]), close(up[0]), close(up[1]), close(last[0]), close(last[1]);
  return news;
}

int main(void) {
  static const struct {
    const char *name;
    void (*let_go)(int[][2]);
  } ways[] = {{"closed", close_all}, {"read", read_all}, {"their process ends", end}};
  begin();
  for (size_t at = 0; at < sizeof ways / sizeof *ways; at++) {
    printf("%s: write %s", ways[at].name, room(ways[at].let_go, by_write));
    printf(", poll %s", room(ways[at].let_go, by_poll));
    printf(", epoll_wait %s\n", room(ways[at].let_go, by_epoll));
  }
  return 0;
}
