/* A process connects with each program that it runs, and its children do. Every connection says who has made it.
 *   images PATH            goes through all of them
 *   images PATH once TEXT  connects one time */
#include <pthread.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static char *self, *path;

static void say(int fd, const char *text) {
  if (write(fd, text, strlen(text)) != (ssize_t)strlen(text)) _exit(3);
}
static int connected(const char *text) {
  struct sockaddr_un to = {.sun_family = AF_UNIX};
  strncpy(to.sun_path, path, sizeof to.sun_path - 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0 || connect(fd, (struct sockaddr *)&to, sizeof to)) _exit(2);
  say(fd, text);
  return fd;
}
static void run(const char *step, const char *argument) {
  execv(self, (char *[]){self, path, (char *)step, (char *)argument, NULL});
  _exit(4);
}
static void wait_for(pid_t child) {
  int status = 0;
  if (child < 0 || waitpid(child, &status, 0) != child || status != 0) _exit(5);
}

static void *in_thread(void *unused) {
  close(connected("another thread"));
  return unused;
}
static void *goes_on(void *kept) {
  run("second", kept);
  return NULL;
}
static void first(void) {
  int kept = connected("the first program");
  pid_t child = fork();
  if (child == 0) {
    say(kept, ", its child");
    close(connected("a child before exec"));
    run("once", "the program of that child");
  }
  wait_for(child);
  if (posix_spawn(&child, self, NULL, NULL, (char *[]){self, path, "once", "a spawned program", NULL}, environ)) _exit(6);
  wait_for(child);
  pthread_t thread;
  if (pthread_create(&thread, NULL, in_thread, NULL) || pthread_join(thread, NULL)) _exit(7);
  char number[12];
  snprintf(number, sizeof number, "%d", kept);
  /* Not the first thread asks for the next program. */
  if (pthread_create(&thread, NULL, goes_on, number)) _exit(7);
  pthread_join(thread, NULL);
}
static void second(int kept) {
  say(kept, ", and the one after it");
  close(kept);
  close(connected("the second program"));
  run("once", "the third program");
}

int main(int count, char **args) {
  if (count < 2) return 1;
  self = args[0];
  path = args[1];
  if (count < 4) first();
  else if (strcmp(args[2], "second") == 0) second(atoi(args[3]));
  else close(connected(args[3]));
  return 0;
}
