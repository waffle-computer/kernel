#include <assert.h>
#include <wayland-client.h>
#include <wayland-cursor.h>
#include <xkbcommon/xkbcommon.h>

int main(void) {
  struct wl_display *display = wl_display_connect(NULL);
  assert(display);
  assert(wl_display_roundtrip(display) >= 0);
  wl_display_disconnect(display);

  struct wl_cursor cursor = {.image_count = 1};
  assert(wl_cursor_frame(&cursor, 0) == 0);
  assert(xkb_keysym_to_utf32(XKB_KEY_A) == 'A');
  return 0;
}
