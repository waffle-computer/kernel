/* Files that another process changes while this one waits for that. */
#include "other-half.h"
#include "../../kernel/guests/terminals/inotify.h"
#include <sys/epoll.h>
#include <sys/stat.h>

static const char *const WORDS[] = {"access", "modify", "attrib", "written", "closed", "open", "from", "to", "create", "delete"};
static char buffer[4096] __attribute__((aligned(8)));

static void print(ssize_t bytes) {
  if (bytes < 0) return say("read", -1);
  for (char *at = buffer; at < buffer + bytes;) {
    struct inotify_event *event = (struct inotify_event *)at;
    int bit = 0;
    while (!(event->mask & (1u << bit))) bit++;
    printf("%s%s %s\n", bit < 10 ? WORDS[bit] : "ignored", event->mask & IN_ISDIR ? " folder" : "", event->len ? event->name : "");
    at += sizeof *event + event->len;
  }
}
static int change(const char *path) {
  char name[256];
  rest(A_WHILE);
  snprintf(name, sizeof name, "%s/new", path);
  return mkdir(name, 0755) != 0;
}

int main(int count, char **arguments) {
  self = arguments[0];
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (count == 3) return change(arguments[2]);
  char folder[] = "/tmp/watched-XXXXXX";
  if (!mkdtemp(folder)) return 1;
  int fd = inotify_init1(0);
  int watch = inotify_add_watch(fd, folder, IN_CREATE | IN_DELETE);
  say("inotify_add_watch", watch);
  pid_t other = start("change", folder);
  print(read(fd, buffer, sizeof buffer));
  ended(other);

  other = start("change", "/tmp/nowhere");
  struct pollfd one = {fd, POLLIN, 0};
  say("poll", poll(&one, 1, 10));
  ended(other);
  char name[64];
  snprintf(name, sizeof name, "%s/new", folder);
  rmdir(name);
  int epoll = epoll_create1(0);
  struct epoll_event event = {.events = EPOLLIN, .data.u64 = 0x123456789abcdefULL};
  say("epoll_ctl", epoll_ctl(epoll, EPOLL_CTL_ADD, fd, &event));
  memset(&event, 0, sizeof event);
  say("epoll_wait", epoll_wait(epoll, &event, 1, -1));
  printf("%x %llx\n", event.events, (unsigned long long)event.data.u64);
  print(read(fd, buffer, sizeof buffer));

  say("no changes", inotify_add_watch(fd, folder, 0));
  say("no such file", inotify_add_watch(fd, "/tmp/nowhere", IN_CREATE));
  say("no inotify", inotify_add_watch(epoll, folder, IN_CREATE));
  say("no descriptor", inotify_add_watch(77, folder, IN_CREATE));
  say("inotify_rm_watch", inotify_rm_watch(fd, watch));
  print(read(fd, buffer, sizeof buffer));
  say("once more", inotify_rm_watch(fd, watch));
  close(fd);
  fd = inotify_init1(IN_NONBLOCK);
  print(read(fd, buffer, sizeof buffer));
  return rmdir(folder);
}
