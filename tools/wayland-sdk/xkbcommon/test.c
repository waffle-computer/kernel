#include <assert.h>
#include <limits.h>
#include <string.h>
#include <xkbcommon/xkbcommon-compose.h>
#include <xkbcommon/xkbcommon.h>

#ifdef NDEBUG
#error "The keyboard guest needs active assertions"
#endif

/* Read each address so --gc-sections must retain both xkbcommon-dl tables.
 * Only call functions through the signatures in the public headers. */
typedef void (*symbol)(void);
static symbol const volatile required[] = {
    (symbol)xkb_keysym_get_name,
    (symbol)xkb_keysym_from_name,
    (symbol)xkb_keysym_to_utf8,
    (symbol)xkb_keysym_to_utf32,
    (symbol)xkb_context_new,
    (symbol)xkb_context_ref,
    (symbol)xkb_context_unref,
    (symbol)xkb_context_set_user_data,
    (symbol)xkb_context_get_user_data,
    (symbol)xkb_context_include_path_append,
    (symbol)xkb_context_include_path_append_default,
    (symbol)xkb_context_include_path_reset_defaults,
    (symbol)xkb_context_include_path_clear,
    (symbol)xkb_context_num_include_paths,
    (symbol)xkb_context_include_path_get,
    (symbol)xkb_context_set_log_level,
    (symbol)xkb_context_get_log_level,
    (symbol)xkb_context_set_log_verbosity,
    (symbol)xkb_context_get_log_verbosity,
    (symbol)xkb_keymap_new_from_names,
    (symbol)xkb_keymap_new_from_string,
    (symbol)xkb_keymap_new_from_buffer,
    (symbol)xkb_keymap_ref,
    (symbol)xkb_keymap_unref,
    (symbol)xkb_keymap_get_as_string,
    (symbol)xkb_keymap_key_get_syms_by_level,
    (symbol)xkb_keymap_key_repeats,
    (symbol)xkb_keymap_min_keycode,
    (symbol)xkb_keymap_max_keycode,
    (symbol)xkb_keymap_key_for_each,
    (symbol)xkb_keymap_num_layouts,
    (symbol)xkb_keymap_num_layouts_for_key,
    (symbol)xkb_keymap_num_levels_for_key,
    (symbol)xkb_keymap_mod_get_name,
    (symbol)xkb_keymap_mod_get_index,
    (symbol)xkb_state_new,
    (symbol)xkb_state_ref,
    (symbol)xkb_state_unref,
    (symbol)xkb_state_update_mask,
    (symbol)xkb_state_update_key,
    (symbol)xkb_state_key_get_syms,
    (symbol)xkb_state_key_get_utf8,
    (symbol)xkb_state_key_get_utf32,
    (symbol)xkb_state_key_get_one_sym,
    (symbol)xkb_state_key_get_layout,
    (symbol)xkb_state_key_get_level,
    (symbol)xkb_state_mod_name_is_active,
    (symbol)xkb_state_mod_index_is_active,
    (symbol)xkb_state_serialize_mods,
    (symbol)xkb_state_serialize_layout,
    (symbol)xkb_compose_table_new_from_locale,
    (symbol)xkb_compose_table_unref,
    (symbol)xkb_compose_state_new,
    (symbol)xkb_compose_state_unref,
    (symbol)xkb_compose_state_feed,
    (symbol)xkb_compose_state_reset,
    (symbol)xkb_compose_state_get_status,
    (symbol)xkb_compose_state_get_utf8,
    (symbol)xkb_compose_state_get_one_sym,
};
_Static_assert(sizeof(required) / sizeof(*required) == 50 + 9,
               "Review xkbcommon-dl core and compose symbols on upgrade");

static const char keymap[] =
    "xkb_keymap {"
    " xkb_keycodes { <AC01> = 38; };"
    " xkb_types { type \"TWO_LEVEL\" { modifiers = Shift;"
    "   map[None] = Level1; map[Shift] = Level2; }; };"
    " xkb_compatibility {};"
    " xkb_symbols { key <AC01> { type = \"TWO_LEVEL\", [ a, A ] }; };"
    "};";

static void check_key(struct xkb_state *state, xkb_keysym_t sym,
                      const char *expected) {
  const xkb_keycode_t ac01 = 38;
  char text[8];
  assert(xkb_state_key_get_one_sym(state, ac01) == sym);
  assert(xkb_state_key_get_utf8(state, ac01, text, sizeof(text)) == 1);
  assert(!strcmp(text, expected));
}

static void check_keymap(struct xkb_context *context) {
  struct xkb_keymap *map = xkb_keymap_new_from_string(
      context, keymap, XKB_KEYMAP_FORMAT_TEXT_V1, XKB_KEYMAP_COMPILE_NO_FLAGS);
  assert(map);
  struct xkb_state *state = xkb_state_new(map);
  assert(state);
  check_key(state, XKB_KEY_a, "a");
  xkb_mod_index_t shift = xkb_keymap_mod_get_index(map, XKB_MOD_NAME_SHIFT);
  assert(shift < sizeof(xkb_mod_mask_t) * CHAR_BIT);
  xkb_state_update_mask(state, 1u << shift, 0, 0, 0, 0, 0);
  check_key(state, XKB_KEY_A, "A");
  xkb_state_unref(state);
  xkb_keymap_unref(map);
}

static void check_compose(struct xkb_context *context) {
  const char rules[] = "<dead_acute> <a> : \"á\" aacute\n";
  struct xkb_compose_table *table = xkb_compose_table_new_from_buffer(
      context, rules, sizeof(rules) - 1, "C", XKB_COMPOSE_FORMAT_TEXT_V1,
      XKB_COMPOSE_COMPILE_NO_FLAGS);
  assert(table);
  struct xkb_compose_state *state =
      xkb_compose_state_new(table, XKB_COMPOSE_STATE_NO_FLAGS);
  assert(state);
  assert(xkb_compose_state_feed(state, XKB_KEY_dead_acute) ==
         XKB_COMPOSE_FEED_ACCEPTED);
  assert(xkb_compose_state_get_status(state) == XKB_COMPOSE_COMPOSING);
  assert(xkb_compose_state_feed(state, XKB_KEY_a) == XKB_COMPOSE_FEED_ACCEPTED);
  assert(xkb_compose_state_get_status(state) == XKB_COMPOSE_COMPOSED);
  assert(xkb_compose_state_get_one_sym(state) == XKB_KEY_aacute);
  char text[8];
  assert(xkb_compose_state_get_utf8(state, text, sizeof(text)) == 2);
  assert(!strcmp(text, "á"));
  xkb_compose_state_reset(state);
  assert(xkb_compose_state_get_status(state) == XKB_COMPOSE_NOTHING);
  xkb_compose_state_unref(state);
  xkb_compose_table_unref(table);
}

int main(void) {
  for (size_t i = 0; i < sizeof(required) / sizeof(*required); i++)
    assert(required[i]);
  struct xkb_context *context =
      xkb_context_new(XKB_CONTEXT_NO_DEFAULT_INCLUDES);
  assert(context);
  assert(xkb_context_num_include_paths(context) == 0);
  check_keymap(context);
  check_compose(context);
  xkb_context_unref(context);
  return 0;
}
