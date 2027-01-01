/* Input that nobody has read yet: when nobody looks at its echo, when the mode changes, and when whoever types throws something away. */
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

/* Each end calls what it reads its input. */
static void flushes(void) {
  static const struct {
    int what;
    const char *name;
  } KINDS[] = {{TCIFLUSH, "TCIFLUSH"}, {TCOFLUSH, "TCOFLUSH"}, {TCIOFLUSH, "TCIOFLUSH"}};
  for (int at = 0; at < 3; at++) {
    open_pair();
    make_raw(slave, 1, 0);
    put(slave, "out");
    put(master, "in");
    until_holds(slave, 2);
    until_holds(master, 3);
    printf("%s by the master %s", KINDS[at].name, did(tcflush(master, KINDS[at].what)));
    printf(", input %s", left_in(slave));
    printf(", output %s\n", left_in(master));
    close_pair();
  }
}

/* Where a tab ends says in which column the cursor stands. A flush moves nothing on the screen, whoever asks for it. */
static void stays(void) {
  enum { NOBODY, MASTER, SLAVE, KEY };
  static const char *const WHO[] = {"nobody", "the master", "the slave", "the interrupt key"};
  for (int who = NOBODY; who <= KEY; who++)
    for (int is_read = 1; is_read >= 0; is_read--) {
      open_pair();
      put(slave, "abc");
      until_holds(master, 3);
      if (is_read) left_in(master);
      if (who == MASTER) tcflush(master, TCIFLUSH);
      if (who == SLAVE) tcflush(slave, TCOFLUSH);
      if (who == KEY) put(master, "\003");
      put(master, "\t");
      rest(AT_REST_MS);
      left_in(master);
      put(master, "\177");
      rest(AT_REST_MS);
      printf("%s flushes what is %s: a tab goes away with %s\n", WHO[who], is_read ? "read" : "unread", left_in(master));
      close_pair();
    }
}

/* The master belongs to no job, so nobody is stopped for it. */
static void flushes_master(void) {
  say(did(tcflush(master, TCIFLUSH)));
  say(did(tcdrain(master)));
  tcflush(slave, TCIFLUSH);
  say("the slave is flushed too");
}
static void behind_there(void) {
  lends_master = 1;
  struct job job = start(flushes_master, OWN_GROUP);
  printf("from the background, tcflush %s", said(job));
  printf(", tcdrain %s", said(job));
  printf(", and for the slave it is %s\n", stop_of(job.pid));
  send_to(job.pid, SIGKILL);
  puts(end_of(job));
}
static void behind(void) { in_session(behind_there); }

int main(int count, char **args) {
  static const struct scene scenes[] = {{"unseen", unseen}, {"turned", turned}, {"flushes", flushes}, {"behind", behind}, {"stays", stays}, {0}};
  return play(count, args, scenes);
}
