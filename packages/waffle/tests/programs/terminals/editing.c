/*
 * The rules of a line, as a table: how the terminal is set, what is typed, and then which lines a program reads, what
 * comes back as echo, and which signals were sent. All of it happens in one session, on one terminal.
 */
#include "common.h"

static pid_t copy(void) { return fork(); }

enum {
  /* A cell that goes wrong shouldn't hold up the others for long. */
  CELL_MS = PATIENCE_MS / 5,
  /* Shows where the output of a cell ends. No cell types it. */
  MARK = '|',
  /* Stands for a zero byte in the texts below. */
  ZERO = '~',
  KEYS = 2,
};
struct modes {
  tcflag_t in_on, in_off, out_on, out_off, on, off;
  /* Special characters. Their number is one more here, so that no entry means none. */
  struct key {
    int slot;
    int byte;
  } keys[KEYS];
};
#define KEY(slot, byte) {(slot) + 1, (byte)}
struct cell {
  const char *what;
  struct modes modes;
  /* What a program prints before anything is typed. Each byte has to come out as it is. */
  const char *before;
  /* Typed first, until so many bytes of echo came back and so many bytes of input are there. */
  const char *first;
  int echoed, holds;
  /* Then a program prints this, throws something away (a selector of `tcflush`, one more), and sets this. */
  const char *between;
  int flush;
  struct modes later;
  const char *typed;
  /* The signal of a key in it that throws finished lines away. Until it comes, a program could still read them. */
  int throws;
  /* How many lines there are to read, 1 when nothing is said. Without lines, how many bytes. */
  int reads;
  /* What a program prints at the end, which shows the column. */
  const char *after;
};

static struct termios usual(void) {
  static const struct {
    int slot;
    int byte;
  } keys[] = {{VINTR, 3}, {VQUIT, 034}, {VERASE, 0177}, {VKILL, 025}, {VEOF, 4}, {VSTART, 021}, {VSTOP, 023}, {VSUSP, 032}, {VREPRINT, 022}, {VWERASE, 027}, {VLNEXT, 026}, {VEOL, 0}, {VEOL2, 0}, {VMIN, 1}, {VTIME, 0}};
  struct termios all;
  if (tcgetattr(slave, &all) != 0) give_up("tcgetattr");
  all.c_iflag = ICRNL | IMAXBEL | IUTF8;
  all.c_oflag = OPOST | ONLCR;
  all.c_lflag = ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | IEXTEN;
  /* VMIN and VEOF have different numbers here, so the order doesn't matter. */
  for (size_t at = 0; at < sizeof keys / sizeof *keys; at++) all.c_cc[keys[at].slot] = (cc_t)keys[at].byte;
  return all;
}
static void change(struct termios *all, const struct modes *by) {
  all->c_iflag = (all->c_iflag | by->in_on) & ~by->in_off;
  all->c_oflag = (all->c_oflag | by->out_on) & ~by->out_off;
  all->c_lflag = (all->c_lflag | by->on) & ~by->off;
  for (int at = 0; at < KEYS; at++)
    if (by->keys[at].slot) all->c_cc[by->keys[at].slot - 1] = (cc_t)by->keys[at].byte;
}
static void type(const char *text) {
  char bytes[TEXT_BYTES];
  size_t length = strlen(text);
  for (size_t at = 0; at < length; at++) bytes[at] = (char)(text[at] == ZERO ? 0 : text[at]);
  if (write(master, bytes, length) != (ssize_t)length) give_up("type");
}
static int comes(int fd, int event) {
  struct pollfd ask = {fd, (short)event, 0};
  int count;
  while ((count = poll(&ask, 1, CELL_MS)) < 0 && errno == EINTR) continue;
  return count > 0 && (ask.revents & event);
}

static volatile sig_atomic_t heard[NSIG];
static void on_signal(int signal) { heard[signal]++; }
static void print_signals(void) {
  static const struct {
    int signal;
    const char *name;
  } all[] = {{SIGINT, "SIGINT"}, {SIGQUIT, "SIGQUIT"}, {SIGTSTP, "SIGTSTP"}};
  for (size_t at = 0; at < sizeof all / sizeof *all; at++)
    if (heard[all[at].signal]) printf("; %s %d", all[at].name, (int)heard[all[at].signal]);
  for (int signal = 0; signal < NSIG; signal++) heard[signal] = 0;
}
static void until_heard(int signal) {
  for (int end = now_ms() + CELL_MS; !heard[signal] && now_ms() < end;) rest(1);
}

static char echo[TEXT_BYTES];
static size_t echo_length;
/* Adds output to the echo, up to a number of bytes or to the byte that ends it. */
static int takes_echo(size_t most, int end) {
  while (echo_length < most) {
    if (!comes(master, POLLIN) || read(master, echo + echo_length, 1) != 1) return 0;
    if (end && echo[echo_length] == end) return 1;
    echo_length++;
  }
  return 1;
}
static const char *line_there(void) { return comes(slave, POLLIN) ? got(slave) : "nothing"; }
static void print_input(const struct cell *cell, int has_lines) {
  int reads = cell->reads ? cell->reads : 1;
  if (!has_lines) {
    printf("%s", comes(slave, POLLIN) ? exactly(slave, (size_t)reads) : "nothing");
    return;
  }
  for (int at = 0; at < reads; at++) printf(at ? ", %s" : "%s", line_there());
}
/* Nothing is typed before this is at the master. A signal key throws away what is still on its way there. */
static void print_before(const char *text) {
  put(slave, text);
  if (!takes_echo(strlen(text), 0)) printf("less output, ");
}
/* Nothing is left of the cell before, and the cursor is at the beginning of a line. */
static void begin(void) {
  struct termios all = usual();
  tcsetattr(slave, TCSAFLUSH, &all);
  put(slave, "\n");
  echo_length = 0;
  takes_echo(sizeof echo, '\n');
  echo_length = 0;
}
static void first_part(const struct cell *cell, struct termios *all) {
  type(cell->first);
  if (!takes_echo(echo_length + (size_t)cell->echoed, 0)) printf("less echo, ");
  if (cell->holds) until_holds(slave, cell->holds);
  if (cell->between) put(slave, cell->between);
  if (cell->flush) tcflush(slave, cell->flush - 1);
  change(all, &cell->later);
  tcsetattr(slave, TCSANOW, all);
}
static void run_cell(const struct cell *cell) {
  begin();
  struct termios all = usual();
  change(&all, &cell->modes);
  tcsetattr(slave, TCSANOW, &all);
  printf("%s: ", cell->what);
  if (cell->before) print_before(cell->before);
  if (cell->first) first_part(cell, &all);
  if (cell->typed) type(cell->typed);
  if (cell->throws) until_heard(cell->throws);
  print_input(cell, (all.c_lflag & ICANON) != 0);
  /* What was typed before the end of the line has its echo by now, and it comes before what is printed now. */
  const char mark[] = {MARK, 0};
  if (!comes(slave, POLLOUT)) printf(", no room");
  if (cell->after) put(slave, cell->after);
  put(slave, mark);
  int has_end = takes_echo(sizeof echo, MARK);
  printf("; echo %s%s", quoted(echo, (ssize_t)echo_length), has_end ? "" : " without an end");
  print_signals();
  puts("");
}
static void run_all(const struct cell *cells) {
  handle(SIGINT, on_signal, SA_RESTART);
  handle(SIGQUIT, on_signal, SA_RESTART);
  handle(SIGTSTP, on_signal, SA_RESTART);
  for (; cells->what; cells++) run_cell(cells);
}
#define TABLE(name, ...)                              \
  static void name##_there(void) {                    \
    static const struct cell cells[] = {__VA_ARGS__, {0}}; \
    run_all(cells);                                   \
  }                                                   \
  static void name(void) { in_session(name##_there); }

/* The keys that send a signal. They take the line and its echo with them, but not what was echoed before. */
TABLE(signals,
  {"interrupt", .typed = "ab\003Z\n"},
  {"quit", .typed = "ab\034Z\n"},
  {"suspend", .typed = "ab\032Z\n"},
  {"finished lines go too", .before = "out", .first = "old", .echoed = 3, .typed = "x\ny\004more\003Z\n", .throws = SIGINT},
  {"DEL as interrupt", .modes = {.keys = {KEY(VINTR, 0177)}}, .typed = "ab\177Z\n"},
  {"DEL as quit", .modes = {.keys = {KEY(VQUIT, 0177)}}, .typed = "ab\177Z\n"},
  {"DEL as suspend", .modes = {.keys = {KEY(VSUSP, 0177)}}, .typed = "ab\177Z\n"},
  {"a letter as suspend", .modes = {.keys = {KEY(VSUSP, '#')}}, .typed = "ab#Z\n"},
  {"NOFLSH", .modes = {.on = NOFLSH}, .typed = "p\nq\032Z\n", .reads = 2},
  {"NOFLSH, two keys", .modes = {.on = NOFLSH}, .typed = "p\nx\034y\003Z\n", .reads = 2},
  {"without ECHO", .modes = {.off = ECHO}, .typed = "ab\034Z\n"},
  {"without ECHOCTL", .modes = {.off = ECHOCTL}, .typed = "ab\034Z\n"},
  {"without ISIG", .modes = {.off = ISIG}, .typed = "ab\034Z\n"},
  {"without a key", .modes = {.keys = {KEY(VINTR, 0)}}, .typed = "ab\003~Z\n"},
  {"without lines", .modes = {.off = ICANON}, .typed = "ab\003Z\n", .reads = 2},
  {"after redrawing", .typed = "ab\022\003Z\n"},
  {"after erasing", .typed = "ab\177\003Z\n"},
  {"after killing", .typed = "ab\025c\003Z\n"},
  {"after quoting", .typed = "a\026\003Z\n"},
  {"only new lines echo", .modes = {.on = ECHONL, .off = ECHO}, .typed = "p\nq\n\003Z\n", .throws = SIGINT},
  {"only new lines echo, NOFLSH", .modes = {.on = ECHONL | NOFLSH, .off = ECHO}, .typed = "p\nq\n\003Z\n", .reads = 3},
  {"a return as interrupt, column 0", .modes = {.in_off = ICRNL, .out_on = ONOCR, .off = ECHOCTL, .keys = {KEY(VINTR, '\r')}}, .typed = "ab\rZ\n"},
  {"a return as interrupt, column 1", .modes = {.in_off = ICRNL, .out_on = ONOCR, .off = ECHOCTL, .keys = {KEY(VINTR, '\r')}}, .before = "p", .typed = "ab\rZ\n"},
  {"a tab after it", .before = "ppp", .typed = "abc\003\t\177Z\n"})

/* VERASE takes one character, and wipes as many columns as it had. After it a return shows whether the column is 0. */
TABLE(erases,
  {"in the middle", .typed = "helx\177lo\r"},
  {"a control character", .modes = {.out_on = ONOCR}, .typed = "\001\177\004", .after = "\r"},
  {"after a letter of two bytes", .modes = {.out_on = ONOCR}, .typed = "\303\251\001\177\004", .after = "\r"},
  {"a letter of two bytes", .modes = {.out_on = ONOCR}, .typed = "A\303\251\177\004", .after = "\r"},
  {"nothing is left", .modes = {.out_on = ONOCR}, .typed = "\303\251\177\004", .after = "\r"},
  {"without ECHOCTL it has no column", .modes = {.out_on = ONOCR, .off = ECHOCTL}, .typed = "A\001\177\004", .after = "\r"},
  {"without ECHOE", .modes = {.out_on = ONOCR, .off = ECHOE}, .typed = "Ax\177\004", .after = "\r"},
  {"without ECHOE and ECHOCTL", .modes = {.out_on = ONOCR, .off = ECHOE | ECHOCTL}, .typed = "Ax\177\004", .after = "\r"},
  {"without ECHO", .modes = {.out_on = ONOCR, .off = ECHO}, .typed = "Ax\177\004", .after = "\r"},
  {"nothing to erase", .modes = {.out_on = ONOCR}, .typed = "\177\004", .after = "\r"},
  {"four bytes", .typed = "A\360\237\230\200\177\n"},
  {"bytes without IUTF8", .modes = {.in_off = IUTF8}, .typed = "A\303\251\177\n"},
  {"half a letter", .typed = "A\342\202\177\n"},
  {"no first byte", .typed = "\200\277\177\n"},
  {"a letter and no first byte", .typed = "A\200\277\177\n"},
  {"a letter in two parts", .first = "a\004b\nc\342", .echoed = 5, .holds = 3, .typed = "\202\254\177\004d\n", .reads = 4},
  {"backspace as the key", .modes = {.keys = {KEY(VERASE, '\b')}}, .typed = "A\177\b\n"},
  {"a letter as the key", .modes = {.keys = {KEY(VERASE, '#')}}, .typed = "p\004q\nA\303\251\bB\177C#D~\n", .reads = 3},
  {"no key", .modes = {.keys = {KEY(VERASE, 0)}}, .typed = "p\004q\nA\303\251\bB\177C#D~\n", .reads = 3},
  {"DEL without lines", .modes = {.off = ICANON}, .typed = "A\303\251\b\177\n", .reads = 6})

/* The column of output, also when it holds letters of several bytes. */
TABLE(columns,
  {"a letter of two bytes and back", .modes = {.out_on = ONOCR}, .typed = "\004", .after = "\303\251\b\r"},
  {"the same without IUTF8", .modes = {.in_off = IUTF8, .out_on = ONOCR}, .typed = "\004", .after = "\303\251\b\r"},
  {"ONOCR", .modes = {.out_on = ONOCR}, .typed = "\004", .after = "\rA\r"},
  {"OCRNL", .modes = {.out_on = OCRNL, .out_off = ONLCR}, .typed = "\004", .after = "X\r\r"},
  {"OCRNL, ONOCR and ONLRET", .modes = {.out_on = OCRNL | ONOCR | ONLRET, .out_off = ONLCR}, .typed = "\004", .after = "X\r\r"},
  {"without OPOST", .modes = {.out_off = OPOST}, .typed = "\004", .after = "a\n\r\r"},
  {"after two tabs less one", .modes = {.out_on = ONOCR}, .typed = "\t\t\177\004", .after = "\r"},
  {"after a tab less one", .modes = {.out_on = ONOCR}, .typed = "\t\177\004", .after = "\r"},
  {"a redraw that began raw", .modes = {.out_off = OPOST | ONLCR}, .first = "a\022\004", .echoed = 5, .later = {.out_on = OPOST | ONOCR}, .after = "\r!"},
  {"the same with a letter as the key", .modes = {.out_off = OPOST | ONLCR, .keys = {KEY(VREPRINT, '#')}}, .first = "a#\004", .echoed = 4, .later = {.out_on = OPOST | ONOCR}, .after = "\r!"},
  {"the same with a control character", .modes = {.out_off = OPOST | ONLCR, .keys = {KEY(VREPRINT, '#')}}, .first = "\001#\004", .echoed = 6, .later = {.out_on = OPOST | ONOCR}, .after = "\r!"})

/* To erase a tab the cursor goes back to where the tab began, which depends on what is before it. */
TABLE(tabs,
  {"at the beginning", .typed = "\t\177Z\n"},
  {"after a prompt", .before = ">>> ", .typed = "ab\t\177Z\n"},
  {"one column wide", .before = "1234567", .typed = "\t\177Z\n"},
  {"at a stop", .typed = "12345678\t\177Z\n"},
  {"after a tab of the prompt", .before = "\t", .typed = "a\t\177Z\n"},
  {"after other widths", .before = ">>> ", .typed = "\303\251\001\t\177Z\n"},
  {"two of them", .before = "abc", .typed = "X\tY\t\177\177\177Z\n"},
  {"IUTF8 and ECHOCTL went away", .first = "\303\251\001\t", .echoed = 5, .later = {.in_off = IUTF8, .off = ECHOCTL}, .typed = "\177\n"},
  {"after a return in the line", .modes = {.in_off = ICRNL, .off = ECHOCTL}, .before = "ppp", .typed = "\r\t\177Z\n"},
  {"output came between", .before = "ppp", .first = "a\t", .echoed = 2, .between = "xy", .typed = "\177\004"},
  {"a return came between", .before = "ppp", .first = "a\t", .echoed = 2, .between = "\r", .typed = "\177\004"},
  {"a new line came between", .before = "ppp", .first = "a\t", .echoed = 2, .between = "\n", .typed = "\177\004"},
  {"twenty at once", .typed = "\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\027Z\n"})

/* What a typed return and new line become, for the program and as echo. */
#define RAW_IN(in) .in_on = (in), .in_off = (ICRNL | IMAXBEL | IUTF8) & ~(in)
TABLE(newlines,
  {"ICRNL", .modes = {RAW_IN(ICRNL), .off = ICANON}, .typed = "\n\r", .reads = 2},
  {"ICRNL without OPOST", .modes = {RAW_IN(ICRNL), .out_off = OPOST, .off = ICANON}, .typed = "\n\r", .reads = 2},
  {"INLCR", .modes = {RAW_IN(INLCR), .off = ICANON}, .typed = "\n\r", .reads = 2},
  {"ICRNL and INLCR", .modes = {RAW_IN(ICRNL | INLCR), .off = ICANON}, .typed = "\n\r", .reads = 2},
  {"IGNCR and ICRNL", .modes = {RAW_IN(IGNCR | ICRNL), .off = ICANON}, .typed = "\r\n", .reads = 1},
  {"neither, without ECHOCTL", .modes = {RAW_IN(0), .off = ICANON | ECHOCTL}, .typed = "\n\r", .reads = 2},
  {"OCRNL, without ECHOCTL", .modes = {RAW_IN(0), .out_on = OCRNL, .out_off = ONLCR, .off = ICANON | ECHOCTL}, .typed = "\n\r", .reads = 2},
  {"ECHONL without ECHO", .modes = {RAW_IN(0), .on = ECHONL, .off = ICANON | ECHO}, .typed = "\n\r", .reads = 2},
  {"ISTRIP comes first", .modes = {RAW_IN(ISTRIP | ICRNL), .off = ICANON}, .typed = "\212\215", .reads = 2},
  {"a return in a line", .modes = {RAW_IN(IUTF8)}, .typed = "A\r\177B\004C\rD\004", .reads = 2},
  {"a return in a line, without ECHOCTL", .modes = {RAW_IN(IUTF8), .off = ECHOCTL}, .typed = "A\r\177B\004C\rD\004", .reads = 2},
  {"a new line that becomes one", .modes = {RAW_IN(INLCR)}, .typed = "A\n\177B\004C\nD\004", .reads = 2},
  {"lines with ECHONL", .modes = {.on = ECHONL, .off = ECHO}, .typed = "a\nb\r", .reads = 2})

/* VWERASE takes the last word and what is behind it. */
TABLE(words,
  {"signs are between words", .typed = "p\none.two/?  \027Z\n", .reads = 2},
  {"an underscore is a letter", .typed = "ab _x2_A\027Z\n"},
  {"only signs behind it", .typed = "ab-* \t\027Z\n"},
  {"no word", .typed = "  .-  \027Z\n"},
  {"nothing", .typed = "\027Z\n"},
  {"two of them", .typed = "a b c\027\027Z\n"},
  {"a letter of two bytes", .typed = "a x\303\251z\027Z\n"},
  {"a letter of four bytes", .typed = "a x\360\237\230\200z\027Z\n"},
  {"a letter that begins like a sign", .typed = "a x\327\220z\027Z\n"},
  {"quoted bytes", .typed = "a b\026\n\026\003\027Z\n"},
  {"the bytes without a first one stay", .typed = "\200\277a\342\202\027\n"},
  {"without IUTF8", .modes = {.in_off = IUTF8}, .typed = "a x\303\251z\027\n"},
  {"another key", .modes = {.keys = {KEY(VWERASE, '#')}}, .typed = "a b#c\027Z\n"},
  {"no key", .modes = {.keys = {KEY(VWERASE, 0)}}, .typed = "a b\027~Z\n"},
  {"without IEXTEN", .modes = {.off = IEXTEN}, .typed = "a b\027Z\n"},
  {"without lines", .modes = {.off = ICANON}, .typed = "a b\027Z", .reads = 5},
  {"quoted", .typed = "a b\026\027Z\n"},
  {"a control character", .typed = "a b\001\027\004"},
  {"without ECHOE", .modes = {.off = ECHOE}, .typed = "a b\001\027\004"},
  {"without ECHOCTL", .modes = {.off = ECHOCTL}, .typed = "a b\001\027\004"},
  {"without ECHO", .modes = {.off = ECHO}, .typed = "a b\001\027\004"},
  {"tabs behind it", .typed = "a \303\251\t \t\001\027\004"})

/* VKILL takes the line. */
TABLE(kills,
  {"the usual key", .typed = "p\004a\303\251\025\025Z\004", .reads = 2},
  {"without ECHOK", .modes = {.off = ECHOK}, .typed = "a\303\251\025\025Z\004"},
  {"without ECHOCTL", .modes = {.off = ECHOCTL}, .typed = "a\303\251\025\025Z\004"},
  {"without both", .modes = {.off = ECHOCTL | ECHOK}, .typed = "a\303\251\025\025Z\004"},
  {"without ECHO", .modes = {.off = ECHO}, .typed = "a\303\251\025\025Z\004"},
  {"without OPOST", .modes = {.out_off = OPOST}, .typed = "abc\025Z\n"},
  {"a letter as the key", .modes = {.keys = {KEY(VKILL, '#')}}, .typed = "a\303\251##Z\004"},
  {"a letter as the key, without IEXTEN and ECHOK", .modes = {.off = IEXTEN | ECHOK, .keys = {KEY(VKILL, '#')}}, .typed = "a\303\251##Z\004"},
  {"DEL as the key", .modes = {.keys = {KEY(VKILL, 0177), KEY(VERASE, 0)}}, .typed = "a\303\251\177\177Z\004"},
  {"a tab as the key", .modes = {.keys = {KEY(VKILL, '\t')}}, .typed = "a\303\251\t\tZ\004"},
  {"a new line as the key", .modes = {.keys = {KEY(VKILL, '\n')}}, .typed = "a\303\251\n\nZ\004"})
/* ECHOKE wipes the line instead of showing the key. */
TABLE(kill_wipes, {"with ECHOKE", .modes = {.on = ECHOKE}, .typed = "ab\001\025Z\n"})

/* VREPRINT shows the line again, and changes nothing of it. */
TABLE(redraws,
  {"only the line that isn't finished", .first = "p\nxy\004abx\177", .echoed = 11, .holds = 4, .typed = "\022\022Z\n\022q\n", .reads = 4},
  {"another key", .modes = {.keys = {KEY(VREPRINT, '#')}}, .typed = "a#b\022Z\n"},
  {"no key", .modes = {.keys = {KEY(VREPRINT, 0)}}, .typed = "a~\022Z\n"},
  {"without ECHO", .modes = {.off = ECHO}, .typed = "a\022Z\n"},
  {"without ECHOCTL", .modes = {.off = ECHOCTL}, .typed = "a\022Z\n"},
  {"without IEXTEN", .modes = {.off = IEXTEN}, .typed = "a\022Z\n"},
  {"without lines", .modes = {.off = ICANON}, .typed = "a\022Z", .reads = 3},
  {"quoted bytes do nothing", .typed = "\303\251\t\026\022\026\n\026\003\022\004"},
  {"returns with ONOCR", .modes = {.out_on = ONOCR}, .typed = "a\026\r\026\r\026\n\001\022\004"},
  {"returns with ONOCR, without ECHOCTL", .modes = {.out_on = ONOCR, .off = ECHOCTL}, .typed = "a\026\r\026\r\026\n\001\022\004"},
  {"returns that show nothing", .modes = {RAW_IN(0), .out_on = ONOCR, .off = ECHOCTL}, .typed = "\r\rab\r\rc\177\177X\r\r\022\004\rY\022\004", .reads = 2})

/* VLNEXT takes the meaning from the next byte. */
TABLE(quotes,
  {"in two parts", .first = "A\026", .echoed = 3, .typed = "\nB\nC\004", .reads = 2},
  {"every key", .modes = {.in_on = IGNCR, .keys = {KEY(VEOL, ';')}}, .typed = "\026\003\026\034\026\032\026\177\026\025\026\004\026;\026\r\026~\026\026\n"},
  {"ISTRIP comes first", .modes = {.in_on = ISTRIP | INLCR, .keys = {KEY(VLNEXT, '#')}}, .typed = "\243\212B\r"},
  {"no key", .modes = {.keys = {KEY(VLNEXT, 0)}}, .typed = "~\026\n"},
  {"another key", .modes = {.keys = {KEY(VLNEXT, '#')}}, .typed = "\026#\003\n"},
  {"without IEXTEN", .modes = {.off = IEXTEN}, .typed = "\026\n"},
  {"without lines", .modes = {.off = ICANON}, .typed = "\026\n", .reads = 2},
  {"input was thrown away", .first = "A\026", .echoed = 3, .flush = TCIFLUSH + 1, .typed = "\nB\n"},
  {"input and output were", .first = "A\026", .echoed = 3, .flush = TCIOFLUSH + 1, .typed = "\nB\n"},
  {"output was", .first = "A\026", .echoed = 3, .flush = TCOFLUSH + 1, .typed = "\nB\n"},
  {"the key and ECHOCTL went away", .first = "\026", .echoed = 2, .later = {.off = IEXTEN | ECHOCTL, .keys = {KEY(VLNEXT, 0)}}, .typed = "\nB\n"},
  {"a new line has two columns", .typed = "A\026\n\177B\n"},
  {"and also before a tab", .typed = "A\026\n\t\177B\n"})

/* Two settings with the same key: which of them counts. */
#define SAME(one, other, byte) {.keys = {KEY(one, byte), KEY(other, byte)}}
TABLE(same_keys,
  {"quote and interrupt", .modes = SAME(VLNEXT, VINTR, 026), .typed = "A\026\nB\n"},
  {"quote and quit", .modes = SAME(VLNEXT, VQUIT, 026), .typed = "A\026\nB\n"},
  {"quote and suspend", .modes = SAME(VLNEXT, VSUSP, 026), .typed = "A\026\nB\n"},
  {"quote and erase", .modes = SAME(VLNEXT, VERASE, 026), .typed = "A\026\nB\n", .reads = 2},
  {"quote and kill", .modes = SAME(VLNEXT, VKILL, 026), .typed = "A\026\nB\n", .reads = 2},
  {"quote and end of file", .modes = SAME(VLNEXT, VEOF, 026), .typed = "A\026\nB\n"},
  {"quote and end of line", .modes = SAME(VLNEXT, VEOL, 026), .typed = "A\026\nB\n"},
  {"word and erase", .modes = SAME(VWERASE, VERASE, 027), .typed = "A bc\027Z\n"},
  {"word and kill", .modes = SAME(VWERASE, VKILL, 027), .typed = "A bc\027Z\n"},
  {"word and quote", .modes = SAME(VWERASE, VLNEXT, 027), .typed = "A bc\027Z\n"},
  {"word and end of file", .modes = SAME(VWERASE, VEOF, 027), .typed = "A bc\027Z\n"},
  {"word and end of line", .modes = SAME(VWERASE, VEOL, 027), .typed = "A bc\027Z\n"},
  {"word and kill, without IEXTEN", .modes = {.off = IEXTEN, .keys = {KEY(VWERASE, 027), KEY(VKILL, 027)}}, .typed = "A bc\027Z\n"},
  {"redraw and erase", .modes = SAME(VREPRINT, VERASE, 022), .typed = "A bc\022\177Z\n"},
  {"redraw and kill", .modes = SAME(VREPRINT, VKILL, 022), .typed = "A bc\022\177Z\n"},
  {"redraw and word", .modes = SAME(VREPRINT, VWERASE, 022), .typed = "A bc\022\177Z\n"},
  {"redraw and quote", .modes = SAME(VREPRINT, VLNEXT, 022), .typed = "A bc\022\177Z\n"},
  {"redraw and end of file", .modes = SAME(VREPRINT, VEOF, 022), .typed = "A bc\022\177Z\n"},
  {"redraw and end of line", .modes = SAME(VREPRINT, VEOL, 022), .typed = "A bc\022\177Z\n"},
  {"kill and redraw", .modes = SAME(VKILL, VREPRINT, '#'), .typed = "A bc#Z\n"},
  {"kill and erase", .modes = SAME(VKILL, VERASE, '#'), .typed = "A bc#Z\n"},
  {"kill and word", .modes = SAME(VKILL, VWERASE, '#'), .typed = "A bc#Z\n"})

/* The keys that stop output and start it again. What is typed while it is stopped shows later. */
TABLE(flow,
  {"without IXON they are letters", .typed = "\023\021\n"},
  {"the line goes on", .modes = {.in_on = IXON}, .typed = "\023ab\177c\n\021"},
  {"kill", .modes = {.in_on = IXON}, .typed = "\023ab\025Z\n\021"},
  {"word erase", .modes = {.in_on = IXON}, .typed = "\023ab\027Z\n\021"},
  {"redraw", .modes = {.in_on = IXON}, .typed = "\023ab\022Z\n\021"},
  {"a quoted start key", .modes = {.in_on = IXON}, .typed = "\023\026\021\n\021"},
  {"another start key", .modes = {.in_on = IXON, .keys = {KEY(VSTART, '#')}}, .typed = "\023a\021\n#"},
  {"the same key for both", .modes = {.in_on = IXON, .keys = {KEY(VSTART, '#'), KEY(VSTOP, '#')}}, .typed = "#a#\n"},
  {"no start key", .modes = {.in_on = IXON, .keys = {KEY(VSTART, 0)}}, .first = "\023a~\021\n", .holds = 4, .later = {.in_off = IXON}},
  {"without lines", .modes = {.in_on = IXON, .off = ICANON}, .typed = "\023ab\021", .reads = 2},
  {"ISTRIP comes first", .modes = {.in_on = IXON | ISTRIP}, .typed = "\223ab\n\221"},
  {"the stop key is the interrupt key", .modes = {.in_on = IXON, .keys = {KEY(VSTOP, 3)}}, .typed = "a\003b\n\021"},
  {"an interrupt starts it", .modes = {.in_on = IXON}, .typed = "\023a\003Z\n"},
  {"an interrupt with NOFLSH", .modes = {.in_on = IXON, .on = NOFLSH}, .typed = "\023a\003Z\n"},
  {"any key starts it", .modes = {.in_on = IXON | IXANY}, .typed = "\023abc\n"},
  {"a return that is ignored starts it too", .modes = {.in_on = IXON | IXANY | IGNCR}, .typed = "\023\r\004"},
  {"thrown away output keeps the echo", .modes = {.in_on = IXON}, .first = "\023a\n", .holds = 2, .flush = TCOFLUSH + 1, .typed = "\021"},
  {"a tab after the interrupt", .modes = {.in_on = IXON}, .before = "ppp", .typed = "\023abc\003\t\177Z\n"})

/* The signal keys are looked for before a return becomes a new line, so a key that is a new line doesn't mean a return. */
TABLE(mapped_interrupt,
  {"with a new line as interrupt", .modes = {.in_on = IXON}, .first = "\023p\n", .holds = 2, .later = {.in_on = IXANY, .keys = {KEY(VINTR, '\n')}}, .typed = "\rZ\004"},
  {"the same with NOFLSH", .modes = {.in_on = IXON, .on = NOFLSH}, .first = "\023p\n", .holds = 2, .later = {.in_on = IXANY, .keys = {KEY(VINTR, '\n')}}, .typed = "\rZ\004", .reads = 2},
  {"with a return as interrupt", .modes = {.keys = {KEY(VINTR, '\r')}}, .typed = "a\rZ\n"})

/* Leaving the lines forgets a quote, and the line comes before what is typed later. */
static void leaves_lines(void) {
  open_pair();
  struct termios lines = usual(), raw = lines;
  raw.c_lflag &= ~(tcflag_t)ICANON;
  tcsetattr(slave, TCSANOW, &lines);
  put(master, "A\026");
  exactly(master, 3);
  tcsetattr(slave, TCSANOW, &raw);
  printf("a quote: %s", exactly(slave, 1));
  tcsetattr(slave, TCSANOW, &lines);
  put(master, "\nB\n");
  printf(", then %s", line_there());
  printf(", %s\n", line_there());
  put(master, "1\n2\ntail");
  exactly(master, 14);
  tcsetattr(slave, TCSANOW, &raw);
  tcsetattr(slave, TCSANOW, &lines);
  put(master, "z\n");
  char all[64] = "";
  while (strlen(all) < 10 && comes(slave, POLLIN)) {
    ssize_t count = read(slave, all + strlen(all), 10 - strlen(all));
    if (count <= 0) break;
  }
  printf("there and back: %s\n", quoted(all, (ssize_t)strlen(all)));
}

/* The end of a file counts as something to read, though it has no bytes. A read of nothing leaves it there. */
static void ends(void) {
  static char none[1];
  open_pair();
  put(master, "line1\n\004line2\n");
  until_holds(slave, 12);
  printf("holds %d", count_in(slave));
  printf(", %s", got(slave));
  printf(", now %d", count_in(slave));
  printf(", poll %s", events_of(slave, POLLIN, 0));
  printf(", a read of nothing %zd", read(slave, none, 0));
  printf(", %s", got(slave));
  printf(", %s\n", got(slave));
  put(master, "\004");
  printf("alone: poll %s", events_of(slave, POLLIN, CELL_MS));
  printf(", holds %d", count_in(slave));
  printf(", a read of nothing %zd", read(slave, none, 0));
  printf(", poll %s", events_of(slave, POLLIN, 0));
  printf(", %s", got(slave));
  printf(", poll %s\n", events_of(slave, POLLIN, 0));
}

/* A line has room for 4095 bytes. What is typed after them is lost, but the new line isn't, and no one loses the line. */
enum { LINE_ROOM = 4095 };
static void too_long(void) {
  static char many[LINE_ROOM + 50], line[2 * LINE_ROOM];
  open_pair();
  struct termios modes = usual();
  modes.c_lflag &= ~(tcflag_t)ECHO;
  tcsetattr(slave, TCSANOW, &modes);
  memset(many, 'a', sizeof many);
  write(master, many, sizeof many);
  put(master, "\n");
  printf("poll %s", events_of(slave, POLLIN, PATIENCE_MS));
  ssize_t count = read(slave, line, sizeof line);
  int is_a = count > 1;
  for (ssize_t at = 0; at < count - 1; at++) is_a &= line[at] == 'a';
  printf(", %zd bytes, the letters: %d, its end: %s", count, is_a, quoted(line + count - 1, 1));
  printf(", then %s\n", events_of(slave, POLLIN, 0));
  put(master, "next\n");
  printf("the next one: %s\n", line_there());
}

/* The settings are kept as they were given. */
static void settings(void) {
  static const int slots[] = {VINTR, VQUIT, VERASE, VKILL, VEOF, VTIME, VMIN, VSTART, VSTOP, VSUSP, VEOL, VREPRINT, VDISCARD, VWERASE, VLNEXT, VEOL2};
  open_pair();
  struct termios given, seen;
  tcgetattr(slave, &given);
  printf("new:");
  for (size_t at = 0; at < sizeof slots / sizeof *slots; at++) printf(" %o", given.c_cc[slots[at]]);
  puts("");
  given.c_iflag = ICRNL | ISTRIP;
  given.c_oflag = OPOST | ONLCR | ONOCR;
  given.c_lflag = ICANON | ECHO | ISIG | TOSTOP;
  for (size_t at = 0; at < sizeof slots / sizeof *slots; at++) given.c_cc[slots[at]] = (cc_t)(at + 1);
  cfsetispeed(&given, B115200);
  cfsetospeed(&given, B115200);
  tcsetattr(slave, TCSANOW, &given);
  memset(&seen, 0, sizeof seen);
  tcgetattr(master, &seen);
  int same = given.c_iflag == seen.c_iflag && given.c_oflag == seen.c_oflag && given.c_lflag == seen.c_lflag;
  for (size_t at = 0; at < sizeof slots / sizeof *slots; at++) same &= given.c_cc[slots[at]] == seen.c_cc[slots[at]];
  printf("flags and keys the same: %d, speeds: %d\n", same, cfgetispeed(&seen) == B115200 && cfgetospeed(&seen) == B115200);
}

/* Output was full when keys came. Once somebody reads, all of their echo is there, in order, and the line is right. */
static void full(void) {
  open_pair();
  struct termios modes = usual();
  tcsetattr(slave, TCSANOW, &modes);
  int all = fill_up();
  put(master, "a\t\177b\001\177c d\027e\026\ng\022\n");
  static char bytes[1 << 17];
  int count = 0;
  while (count < all) {
    ssize_t more = read(master, bytes, (size_t)(all - count) < sizeof bytes ? (size_t)(all - count) : sizeof bytes);
    if (more <= 0) give_up("read");
    for (ssize_t at = 0; at < more; at++)
      if (bytes[at] != 'x') give_up("echo came too early");
    count += (int)more;
  }
  printf("the line: %s", line_there());
  const char mark[] = {MARK, 0};
  put(slave, mark);
  echo_length = 0;
  int has_end = takes_echo(sizeof echo, MARK);
  printf(", echo %s%s\n", quoted(echo, (ssize_t)echo_length), has_end ? "" : " without an end");
}

int main(int count, char **args) {
  static const struct scene scenes[] = {
      {"signals", signals}, {"erases", erases}, {"columns", columns}, {"tabs", tabs}, {"newlines", newlines}, {"words", words}, {"kills", kills}, {"kill-wipes", kill_wipes}, {"redraws", redraws}, {"quotes", quotes}, {"same-keys", same_keys}, {"flow", flow}, {"mapped-interrupt", mapped_interrupt}, {"leaves-lines", leaves_lines}, {"ends", ends}, {"too-long", too_long}, {"settings", settings}, {"full", full}, {0},
  };
  return play(count, args, scenes);
}
