/* Input that nobody has read yet, when nobody looks at its echo. */
#include "common.h"

static pid_t copy(void) { return fork(); }

/* More than the terminal holds of what is printed. */
enum { LINES = 1000, LINE = 100 };
static void counts(void) {
  char part[4096], line[32];
  int all = 0;
  for (ssize_t count; (count = read(slave, part, sizeof part)) > 0;) all += (int)count;
  snprintf(line, sizeof line, "%d bytes", all);
  say(line);
}
static void type_all(const char *bytes, size_t length) {
  for (size_t done = 0; done < length;) {
    ssize_t count = write(master, bytes + done, length - done);
    if (count <= 0) give_up("type");
    done += (size_t)count;
  }
}
/* Whoever types looks at nothing. The echo has no room soon, and the lines arrive all the same. */
static void unseen(void) {
  open_pair();
  struct job job = start(counts, SAME_GROUP);
  char line[LINE];
  memset(line, 'x', LINE - 1);
  line[LINE - 1] = '\n';
  for (int at = 0; at < LINES; at++) type_all(line, LINE);
  type_all("\004", 1);
  printf("it reads %s\n", said(job));
  puts(end_of(job));
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"unseen", unseen}, {0}};
  return play(count, args, scenes);
}
