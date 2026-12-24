/* What `/proc` says about a program to itself. */
#include "common.h"
#include <signal.h>

enum { LONG = 100000, PAGE = 4096 };

static void print_words(const char *text, ssize_t length) {
  for (ssize_t at = 0; at < length; at += (ssize_t)strlen(text + at) + 1) printf(" [%s]", text + at);
  puts("");
}
static void names(void) {
  static char text[TEXT];
  ssize_t length = read_path("/proc/self/cmdline", text, sizeof text);
  printf("cmdline:");
  print_words(text, length);
  length = readlink("/proc/self/exe", text, sizeof text - 1);
  text[length < 0 ? 0 : length] = 0;
  printf("exe: %s\n", text);
  read_path("/proc/self/comm", text, sizeof text);
  printf("comm: %s", text);
  read_path("/proc/self/status", text, sizeof text);
  int owners = 0;
  for (char *line = text; line; line = strchr(line + 1, '\n')) owners += strncmp(line, "\nUid:", 5) == 0;
  printf("status: %s\nUid lines: %d\n", field_of(text, "Name:\t"), owners);
}
/* Our kernel promises the first page of the arguments there, and Linux has them all. */
static void look_at_long(char **args) {
  static char text[2 * LONG];
  ssize_t length = read_path("/proc/self/cmdline", text, sizeof text);
  size_t before = strlen(args[0]) + 1 + strlen(args[1]) + 1;
  int is_right = length > (ssize_t)before;
  for (ssize_t at = (ssize_t)before; at < length && at < (ssize_t)before + LONG; at++) is_right &= text[at] == 'a';
  if (strcmp(args[1], "is-long") == 0) printf("the argument has %zu bytes, what cmdline has is right: %d\n", strlen(args[2]), is_right);
  else printf("cmdline has a page or more: %d\n", length >= PAGE);
}
static void start_long(char *self, char *way) {
  char *argument = malloc(LONG + 1);
  memset(argument, 'a', LONG);
  argument[LONG] = 0;
  char *args[] = {"self", way, argument, NULL};
  execv(path_of(self), args);
  give_up("execv");
}

int main(int count, char **args) {
  begin();
  if (count > 2 && strncmp(args[1], "is-", 3) == 0) look_at_long(args);
  else if (count > 1 && strcmp(args[1], "long") == 0) start_long(args[0], "is-long");
  else if (count > 1 && strcmp(args[1], "page") == 0) start_long(args[0], "is-page");
  else names();
  return 0;
}
