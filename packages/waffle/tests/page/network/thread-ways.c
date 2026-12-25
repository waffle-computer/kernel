/* A second thread connects to another computer, 198.51.100.7, and so does a program that it starts. */
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <pthread.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void reach(const char *who) {
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(7000)};
  inet_pton(AF_INET, "198.51.100.7", &to.sin_addr);
  char letter;
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  int isThere = fd >= 0 && !connect(fd, (struct sockaddr *)&to, sizeof to) && read(fd, &letter, 1) == 1;
  if (isThere) printf("%s: %c\n", who, letter);
  else printf("%s: %s\n", who, strerror(errno));
  fflush(stdout);
  close(fd);
}
static void *second(void *program) {
  reach("second thread");
  char *argv[] = {program, "child", NULL};
  pid_t child;
  int status = -1, error = posix_spawn(&child, program, NULL, NULL, argv, environ);
  if (error) return printf("posix_spawn: %s\n", strerror(error)), NULL;
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status)) puts("the child failed");
  return NULL;
}
int main(int argc, char **argv) {
  if (argc == 2) return reach(argv[1]), 0;
  pthread_t thread;
  reach("first thread");
  if (pthread_create(&thread, NULL, second, argv[0]) || pthread_join(thread, NULL)) return 1;
  return 0;
}
