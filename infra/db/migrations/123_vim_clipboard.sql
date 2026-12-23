-- Vim and system clipboard mode. 'off' (the default when NULL) keeps registers and the OS
-- clipboard separate apart from "+y / "+p. 'paste' makes plain p/P read the system clipboard;
-- y/d/x/c never write to it. Each member writes only their own row.
ALTER TABLE members ADD COLUMN editor_vim_clipboard TEXT;
