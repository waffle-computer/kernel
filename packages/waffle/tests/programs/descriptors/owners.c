/* Whom a descriptor without a file belongs to. */
#include "common.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>

static void tell_owner(const char *what, int fd) {
  struct stat about;
  need(fstat(fd, &about), what);
  const char *user = about.st_uid == geteuid() ? "mine" : about.st_uid ? "somebody's" : "root's";
  const char *group = about.st_gid == getegid() ? "mine" : about.st_gid ? "somebody's" : "root's";
  printf("%s: the user %s, the group %s, mode %o\n", what, user, group, about.st_mode & 07777);
}
static void pipes(void) {
  int ends[2];
  need(pipe(ends), "pipe");
  tell_owner("the end for reading", ends[0]);
  tell_owner("the end for writing", ends[1]);
  tell_owner("a copy", need(dup(ends[1]), "dup"));
  fflush(stdout);
  pid_t child = checked(fork());
  if (child == 0) {
    tell_owner("in a child", ends[0]);
    fflush(stdout);
    _exit(0);
  }
  need(waitpid(child, NULL, 0), "waitpid");
}
static void sockets(void) {
  int pair[2];
  need(socketpair(AF_UNIX, SOCK_STREAM, 0, pair), "socketpair");
  tell_owner("one of a pair", pair[0]);
  tell_owner("the other", pair[1]);
  tell_owner("a new one", need(socket(AF_INET, SOCK_STREAM, 0), "socket"));
  tell_owner("one for datagrams", need(socket(AF_INET, SOCK_DGRAM, 0), "socket"));
}
/* On Linux all of these share one file, which was there before any program. */
static void others(void) {
  tell_owner("eventfd", need(eventfd(0, 0), "eventfd"));
  tell_owner("epoll", need(epoll_create1(0), "epoll_create1"));
}

static const struct scene SCENES[] = {{"pipes", pipes}, {"sockets", sockets}, {"others", others}};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
