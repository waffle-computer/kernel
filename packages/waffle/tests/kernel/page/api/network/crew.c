/* Who of a command reaches another computer: its first thread, another one, and a program that a thread has started. */
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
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
  struct sockaddr_in to = {.sin_family = AF_INET, .sin_port = htons(443)};
  inet_pton(AF_INET, "203.0.113.7", &to.sin_addr);
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  char byte = 0;
  if (connect(fd, (struct sockaddr *)&to, sizeof to)) printf("%s: %s\n", who, strerror(errno));
  else if (write(fd, "x", 1) != 1 || read(fd, &byte, 1) != 1) printf("%s: no byte\n", who);
  else printf("%s: %c\n", who, byte);
  close(fd);
  fflush(stdout);
}
static void ask(const char *who) {
  struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_STREAM}, *all = 0;
  int error = getaddrinfo("far.test", "443", &hints, &all);
  printf("%s asks: %s\n", who, error ? gai_strerror(error) : "found");
  fflush(stdout);
}
static void start(const char *who, char *self) {
  char *argv[] = {self, (char *)who, NULL};
  pid_t pid;
  int status = 0;
  int error = posix_spawn(&pid, self, NULL, NULL, argv, environ);
  if (error) printf("spawn: %s\n", strerror(error));
  else waitpid(pid, &status, 0);
}
static void *second(void *self) {
  ask("thread");
  reach("thread");
  start("child of a thread", self);
  return NULL;
}
int main(int argc, char **argv) {
  if (argc > 1) return reach(argv[1]), 0;
  pthread_t thread;
  ask("main");
  reach("main");
  if (pthread_create(&thread, NULL, second, "/usr/bin/crew")) return 1;
  pthread_join(thread, NULL);
  reach("main again");
  return 0;
}
