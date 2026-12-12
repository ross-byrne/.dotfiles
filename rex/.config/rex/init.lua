-- Rex server configuration (~/.config/rex/init.lua)
-- Read by the Rex server (keybindings, modes, actions, resume rules).
-- Validate: rex config check
-- Apply:    rex config reload
--
-- Note: macOS app preferences live in UserDefaults (com.superlogical.rex.plist)
-- and are tracked separately as client-prefs.json (GUI) and server-prefs.json
-- (bundled server). Use ./sync-macos-prefs.sh to sync.

-- Pane focus (vim-style hjkl instead of arrow keys)
rex.unbind("alt+cmd+left")
rex.unbind("alt+cmd+down")
rex.unbind("alt+cmd+up")
rex.unbind("alt+cmd+right")

rex.bind("alt+cmd+h", "pane.focus.left")
rex.bind("alt+cmd+j", "pane.focus.down")
rex.bind("alt+cmd+k", "pane.focus.up")
rex.bind("alt+cmd+l", "pane.focus.right")
