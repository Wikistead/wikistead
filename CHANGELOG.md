# Changelog

Notable changes to Wikistead, newest first.

## 0.4.2 (2026-12-28)

### Fixed

- A page that had been edited for a long time could show its whole text twice after a tab left open
  reconnected, for example when a computer woke from sleep. Reconnecting no longer duplicates the text.

After you update, reload any page that was already open in a browser. A page whose text was already
doubled is not changed by the update: restore an earlier version from its history.

## 0.4.1 (2026-12-25)

Initial public release.

Wikistead is a Markdown-first collaborative knowledge base that you can run yourself. This release
includes:

- **Anonymous real-time co-editing.** Send someone a share link and they can edit with you at once,
  without an account. A link is bound to one page or space, can carry an expiry and a password, and
  is revoked in one step.
- **One live-preview surface.** Diagrams, tables, callouts and math render where you type them,
  while the page stays plain Markdown. A vim mode is a keymap toggle on the same surface.
- **Rich blocks that stay Markdown:** Mermaid, Excalidraw, PlantUML (rendered by a service you run,
  off by default), KaTeX math, tables, callouts, columns, tabs, details, task lists, page
  transclusion and embeds.
- **Permissions** with space-to-page inheritance, per-page overrides, groups and roles, backed by
  OpenFGA.
- **Search** that only shows what the viewer may see.
- **History** with revisions, diffs and restore.
- **Publishing:** pages and spaces can be made public; this is off by default for the whole
  workspace.
- **Comments, mentions, watches and notifications.**
- **Export and import:** a page as Markdown or HTML, a whole space as an archive you can import back.
- **An API and an MCP endpoint** with scoped API keys; assistants read and write pages under the same
  permission checks as people.
- **Multi-tenant:** one deployment serves many workspaces, isolated at the database.
- **Twelve interface languages.**
- **Self-hosting** with Docker Compose (an install script generates the secrets) or the Helm chart.
  See [docs/self-hosting.md](docs/self-hosting.md).

