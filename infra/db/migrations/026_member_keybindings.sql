-- Per-member keybinding overrides, a map of command id to chord such as
-- {"editor.toggleVim":"Ctrl-Alt-v"}. NULL means all defaults. Only the member writes their row.
ALTER TABLE members ADD COLUMN keybindings JSONB;
