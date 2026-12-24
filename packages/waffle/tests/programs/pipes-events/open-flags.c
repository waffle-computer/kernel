/* O_NONBLOCK belongs to the open file, so all its descriptors share it, also those of other processes. */
#include "common.h"
#include <signal.h>

static int does_wait(int fd) { return (sure(fcntl(fd, F_GETFL), "F_GETFL") & O_NONBLOCK) == 0; }
static const char *mode(int fd) { return does_wait(fd) ? "waits" : "doesn't wait"; }

static int go[2], done[2];
static void turn(void) {
  tell(done[1], 'd');
  hear(go[0]);
}
static void wait_turn(void) {
  tell(go[1], 'g');
  hear(done[0]);
}

/* Fills it, so that no byte more fits. */
static void fill(int fd) {
  static char block[4096];
  waits(fd, 0);
  while (write(fd, block, sizeof block) > 0) continue;
  while (write(fd, block, 1) > 0) continue;
  waits(fd, 1);
}

static void share(int reader, int writer) {
  pid_t child = checked(fork());
  if (child == 0) {
    printf("child: the reader %s\n", mode(reader));
    turn();
    printf("child: the reader %s, reads %s\n", mode(reader), take(reader));
    waits(reader, 1);
    turn();
    printf("child: a full writer %s, writes %s\n", mode(writer), put(writer, "x"));
    waits(writer, 1);
    tell(done[1], 'd');
    /* It waits until there is room, so its byte comes after all others. */
    printf("child: at last it writes %s\n", put(writer, "x"));
    _exit(0);
  }
  hear(done[0]);
  waits(reader, 0);
  wait_turn();
  printf("parent: the reader %s\n", mode(reader));
  fill(writer);
  waits(writer, 0);
  tell(go[1], 'g');
  hear(done[0]);
  printf("parent: the writer %s\n", mode(writer));
  rest(AT_REST_MS);
  close(writer);
  char last = 0;
  static char block[4096];
  for (ssize_t count; (count = read(reader, block, sizeof block)) > 0;) last = block[count - 1];
  printf("parent: the last byte is %c\n", last);
  printf("%s\n", news_of(child));
}
static void in_pipe(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  share(ends[0], ends[1]);
}
static void in_fifo(void) {
  mkfifo("fifo", 0600);
  int reader = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open("fifo", O_WRONLY), "open");
  waits(reader, 1);
  share(reader, writer);
}

/* A copy shares it too. Neither what else F_SETFL is asked for nor a copy lets anybody write to the end for reading. */
static void copies(void) {
  int ends[2];
  sure(pipe(ends), "pipe");
  int copy = dup(ends[0]);
  waits(copy, 0);
  printf("the first one %s: %s\n", mode(ends[0]), take(ends[0]));
  printf("the other end %s\n", mode(ends[1]));
  fcntl(copy, F_SETFL, O_RDWR);
  printf("the first one %s, and it is still only for reading: %d\n", mode(ends[0]),
         (fcntl(copy, F_GETFL) & O_ACCMODE) == O_RDONLY);
  printf("write to it: %s\n", put(copy, "x"));
  fcntl(copy, F_SETFD, FD_CLOEXEC);
  printf("FD_CLOEXEC of the first one: %d\n", fcntl(ends[0], F_GETFD) & FD_CLOEXEC);
}

/* Two times opened are two open files, and a child gets the one that it was given. */
static void apart(void) {
  mkfifo("fifo", 0600);
  int first = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  int second = sure(open("fifo", O_RDONLY | O_NONBLOCK), "open");
  int writer = sure(open("fifo", O_WRONLY), "open");
  waits(first, 1);
  pid_t child = checked(fork());
  if (child == 0) {
    close(first);
    printf("child: the second one %s, reads %s\n", mode(second), take(second));
    turn();
    printf("child: the second one %s\n", mode(second));
    waits(second, 0);
    _exit(0);
  }
  hear(done[0]);
  waits(second, 1);
  waits(first, 0);
  tell(go[1], 'g');
  printf("%s\n", news_of(child));
  waits(first, 1);
  printf("parent: the first one %s, the second one %s\n", mode(first), mode(second));
  put(writer, "text");
  printf("parent: the second one reads %s\n", take(second));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"pipe", in_pipe}, {"fifo", in_fifo}, {"copies", copies}, {"apart", apart}};
  begin();
  sure(pipe(go), "pipe");
  sure(pipe(done), "pipe");
  return PLAY(scenes, args[1]);
}
