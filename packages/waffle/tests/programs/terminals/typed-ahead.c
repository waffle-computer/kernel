/* Input that nobody has read yet: when nobody looks at its echo and when the mode changes. */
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

/* Whole lines of the greatest length and a part of one wait. The mode goes off and on again, and more is typed. */
enum { LONG = 4095, PIECE = 512 };
/* Linux has less room for one large piece than for many small ones, and nobody reads meanwhile. So this may not wait. */
static void type_pieces(const char *bytes, size_t length) {
  for (size_t done = 0, quiet = 0; done < length && quiet < AT_REST_MS;) {
    ssize_t count = write(master, bytes + done, length - done < PIECE ? length - done : PIECE);
    if (count > 0) done += (size_t)count;
    else quiet++, rest(1);
  }
}
static void turned(void) {
  open_pair();
  fcntl(master, F_SETFL, O_RDWR | O_NONBLOCK);
  local_modes(slave, 0, ECHO);
  static char line[LONG + 1];
  for (char letter = 'A'; letter <= 'D'; letter++) {
    memset(line, letter, LONG);
    line[LONG] = '\n';
    type_pieces(line, letter == 'D' ? LONG : LONG + 1);
  }
  rest(AT_REST_MS);
  local_modes(slave, 0, ICANON);
  local_modes(slave, ICANON, 0);
  type_pieces("XY\n", 3);
  rest(AT_REST_MS);
  int seen[256] = {0}, is_ordered = 1;
  unsigned char part[4096], last = 'A';
  /* It ends when nothing is left to read. */
  int own = another_slave(O_RDONLY | O_NONBLOCK);
  for (int quiet = 0; quiet < AT_REST_MS; quiet++) {
    ssize_t count = read(own, part, sizeof part);
    if (count <= 0) rest(1);
    for (ssize_t at = 0; at < count; at++, quiet = 0) {
      seen[part[at]]++;
      if (part[at] == '\n' || part[at] > 'D') continue;
      is_ordered &= part[at] >= last;
      last = part[at];
    }
  }
  printf("A %d, B %d, C %d, in order %d\n", seen['A'], seen['B'], seen['C'], is_ordered);
}

int main(int count, char **args) {
  static const struct scene scenes[] = {{"unseen", unseen}, {"turned", turned}, {0}};
  return play(count, args, scenes);
}
