/* Which number a new descriptor gets. All are told from the first free one, because a shell may leave more open. */
#include "common.h"
#include <sys/socket.h>
#include <signal.h>
#include <sys/resource.h>

static int first_free(void) {
  int fd = need(open("/dev/null", O_RDONLY), "/dev/null");
  close(fd);
  return fd;
}
static void limit_to(int count) {
  struct rlimit limit;
  need(getrlimit(RLIMIT_NOFILE, &limit), "getrlimit");
  limit.rlim_cur = count;
  need(setrlimit(RLIMIT_NOFILE, &limit), "setrlimit");
}
static void lowest(void) {
  make("f", "f");
  int first = first_free();
  for (int each = 0; each < 6; each++) need(open("f", O_RDONLY), "f");
  puts("six are open");
  close(first + 1);
  close(first + 3);
  close(first + 4);
  printf("open takes %d\n", open("f", O_RDONLY) - first);
  close(first + 1);
  printf("dup takes %d\n", dup(first) - first);
  close(first + 1);
  int ends[2];
  need(pipe(ends), "pipe");
  printf("pipe takes %d and %d\n", ends[0] - first, ends[1] - first);
  printf("F_DUPFD from the third on takes %d\n", fcntl(first, F_DUPFD, first + 2) - first);
  printf("then from there on %d\n", fcntl(first, F_DUPFD, first + 2) - first);
  printf("F_DUPFD from 40 on takes %d\n", fcntl(first, F_DUPFD, 40));
  printf("again: %d\n", fcntl(first, F_DUPFD, 40));
  printf("dup2 to 50: %d\n", dup2(first, 50));
  printf("dup2 onto an open one: %d\n", dup2(first, 40));
  printf("the next open takes %d\n", open("f", O_RDONLY) - first);
}
static void limits(void) {
  make("f", "f");
  int fd = need(open("f", O_RDONLY), "f");
  limit_to(32);
  say("dup2 to the last one", dup2(fd, 31));
  say("dup2 one above", dup2(fd, 32));
  say("dup2 far above", dup2(fd, 100000));
  say("dup2 to -1", dup2(fd, -1));
  say("F_DUPFD from the limit on", fcntl(fd, F_DUPFD, 32));
  close(31);
  say("F_DUPFD from the last on", fcntl(fd, F_DUPFD, 31));
  say("F_DUPFD again", fcntl(fd, F_DUPFD, 31));
}
/* Only one is free, so a pipe finds no room, and it leaves nothing behind. */
static void full(void) {
  make("f", "f");
  limit_to(32);
  int last = -1, fd;
  while ((fd = open("f", O_RDONLY)) >= 0) last = fd;
  say("at the limit, open", fd);
  printf("the last one is %d\n", last);
  say("dup", dup(last));
  say("socket", socket(AF_UNIX, SOCK_STREAM, 0));
  int ends[2] = {-7, -7};
  say("pipe with none free", pipe(ends));
  close(20);
  say("pipe with one free", pipe(ends));
  printf("both are untouched: %d\n", ends[0] == -7 && ends[1] == -7);
  printf("the free one is still free: %d\n", !is_open(20));
  printf("open takes %d\n", open("f", O_RDONLY));
  close(20);
  close(22);
  need(pipe(ends), "pipe");
  printf("pipe with two free takes %d and %d\n", ends[0], ends[1]);
  tell(ends[1], 'x');
  printf("and it works: %c\n", hear(ends[0]));
}
static void shared_memory_folder(void) {
  struct stat about;
  need(stat("/dev/shm", &about), "/dev/shm");
  printf("/dev/shm: %o\n", about.st_mode & 07777);
  int fd = open("/dev/shm/case", O_RDWR | O_CREAT | O_EXCL, 0600);
  say("a new file there", fd);
  write(fd, "hello", 5);
  printf("it has: %s\n", text_of("/dev/shm/case"));
  say("unlink", unlink("/dev/shm/case"));
  say("then open", open("/dev/shm/case", O_RDONLY));
}

static const struct scene SCENES[] = {
    {"lowest", lowest}, {"limits", limits}, {"full", full}, {"shm", shared_memory_folder},
};
int main(int argc, char **argv) { return PLAY(SCENES, argv[1]); }
