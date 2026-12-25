/*
 * Opens `text` in /late, whose file has not come yet, and something happens to the directory meanwhile.
 *   open-waits plain    opens it by its whole path, with a handler for SIGUSR1 that says so
 *   open-waits chdir    a thread opens it from the working directory, and the first thread leaves that one
 *   open-waits reuse    the same through a descriptor, whose number the first thread gives to another directory
 *   open-waits closes   the handler closes the descriptor, and the call is started again
 * The first thread waits until /tmp/go is there.
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define LOOK_US 5000
#define MOST 64

static int directory = AT_FDCWD;
static const char *name = "text";
static int closes;

static void say(const char *text) { (void)!write(STDOUT_FILENO, text, strlen(text)); }
static void handler(int signal) {
  (void)signal;
  if (closes) close(directory);
  say("handled\n");
}
static void *reader(void *unused) {
  char text[MOST] = "";
  int fd = openat(directory, name, O_RDONLY);
  if (fd < 0) {
    say(errno == EBADF ? "EBADF\n" : errno == EINTR ? "EINTR\n" : errno == ENOENT ? "ENOENT\n" : "failed\n");
    return unused;
  }
  if (read(fd, text, MOST - 1) < 0) say("cannot read\n");
  say(text);
  close(fd);
  return unused;
}
static void wait_for_page(void) {
  while (access("/tmp/go", F_OK) != 0) usleep(LOOK_US);
}
static int with_thread(int reuses) {
  pthread_t thread;
  if (pthread_create(&thread, NULL, reader, NULL)) return 1;
  wait_for_page();
  if (reuses) {
    int number = directory;
    if (close(number) || open("/tmp", O_RDONLY | O_DIRECTORY) != number) return 2;
  } else if (chdir("/tmp")) {
    return 3;
  }
  say("moved\n");
  return pthread_join(thread, NULL);
}
int main(int argc, char **argv) {
  const char *way = argc > 1 ? argv[1] : "";
  struct sigaction act = {.sa_handler = handler, .sa_flags = SA_RESTART};
  if (sigaction(SIGUSR1, &act, NULL)) return 1;
  if (strcmp(way, "plain") == 0) {
    name = "/late/text";
    reader(NULL);
    return 0;
  }
  if (strcmp(way, "chdir") == 0) return chdir("/late") ? 1 : with_thread(0);
  directory = open("/late", O_RDONLY | O_DIRECTORY);
  if (directory < 0) return 1;
  if (strcmp(way, "reuse") == 0) return with_thread(1);
  closes = 1;
  reader(NULL);
  return 0;
}
