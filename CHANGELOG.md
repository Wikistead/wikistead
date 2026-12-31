# Changelog

Notable changes to Wikistead, newest first.

## 0.4.3 (2026-12-31)

In 0.4.2 and earlier, the server could stop answering everybody, in one case for a while and in another until
it was restarted. If you run your own server, we recommend updating.

### Fixed

- A database connection could stay in use after its request was over. When none was left, the server answered
  nobody until it was restarted. Every connection is now given back.
- Some unusual page text took the server very long to read, and nobody got an answer in the meantime. It now
  reads the kinds of text we found much faster.
- A malformed request could keep the editing server busy. Such requests are now refused.
- If you run Wikistead from a checkout with `docker compose up` or the `apps` profile, the ports of Postgres, OpenFGA
  and the other services were open to other machines, although the guide said that only the proxy was. They are now
  open to the same machine only. Installations made with `install.sh` or the Helm chart are not affected.
- A click made before a page was ready for editing did not count, and what you typed after it was lost. Now the
  caret goes to the place you clicked as soon as the page is ready. A new page can be typed in without a click.
  Until then, the page says that you can type in a moment. What you type before that is still not kept.
- An AI assistant could not be connected over MCP in a workspace where members sign in with a password only, which is
  how a new installation starts. The connection now opens the sign-in screen and goes on from there. In a workspace
  with several ways to sign in, you can choose one.
- Text right after nested blocks, such as a callout inside a callout, was missing for readers and in exports. It is
  shown again.
- A page with very deeply nested styles or images could not be published. It can be published now.
- When no database connection was free while the page titles for automatic links were being read, the server could
  stop, or that person got no automatic links until the next restart. The next request now tries again.
- When something unexpected went wrong, an API answer could carry the text of the internal error, such as the name of
  an internal host. The answer now says only that something went wrong on the server, and the text goes to the log.
- When the database was busy, the bundled OpenFGA, which decides who may open what, could stop answering until it was
  restarted, and no page opened. It could also run out of memory. Wikistead now installs OpenFGA 1.23.1, which ends
  such waits, and lets it run fewer checks at once.

### Changed

- When all database connections for requests are in use, a request waits five seconds at most and then gets a 503
  (`server_busy`) with `Retry-After`. It used to wait without end. After 30 seconds without a free connection,
  `/api/readyz` answers 503 too, so a load balancer can use another server. `/api/healthz` does not change. The new
  metrics `db_request_connections_in_use`, `db_request_connections_max` and `db_request_connection_timeouts_total`
  show the state.
- Very large or very deep pages now meet some limits. What is past them is shown as text, and nothing you wrote is
  removed. The limits are 16 levels of blocks such as callouts inside each other, 100 levels of quotes and lists (a
  list counts as two), and 100 levels of bold and other styles. One paragraph can hold at least 5,000 marks such as
  `**` or `[`.
- A formula that defines its own commands can grow to 50,000 symbols at most, and all such formulas of an exported
  page to 300,000 together. Beyond that, its source is shown in red.
- A page adds at most 65,536 empty cells to table rows that are shorter than their header.

### Upgrading

Follow [Upgrading](https://github.com/wikistead/wikistead/blob/v0.4.3/docs/self-hosting.md#upgrading). From 0.4.2
there is no database migration and no other step, and nobody has to sign in again. From an older version, read the
notes of 0.4.2 first. Then reload any page that was already open in a browser. If you run an OpenFGA server of your
own, we recommend 1.19.0 or newer.

If you run it from a checkout, run `docker compose --profile apps up -d --build` after the update, without
`--profile apps` if you do not use it. This closes the ports. If other machines could reach them before, somebody may
have read or changed your data.

## 0.4.2 (2026-12-29)

This release fixes several ways to lose text or files, and several permission problems. Updating is
recommended for everyone.

### Before you upgrade

If a script sends your identity provider's token as `Authorization: Bearer`, create an API key and use
that instead. Without this it gets a 401. Scripts that already use an API key need no change.

The web container now listens on port 8080 instead of 80. If you wrote your own proxy settings or manifests,
change the port there. With Docker Compose, download `docker-compose.yml` and `Caddyfile` together with the new
images, and restart the proxy at the end, as the guide says.

### Security

- **Sign-in connections.** Changing the provider, client or claims of an existing connection, and
  trusting its groups or email addresses, now needs a workspace admin. Someone who was only given
  "manage sign-in connections" can still add, name, order, enable and remove connections. A new issuer
  or client ID needs its client secret entered again.
- **Private pages.** A page restored from the trash, or left behind when its private parent was
  deleted, stays private. A page under a private page can no longer be published to the web.
- **Unpublished drafts.** The real-time editing server now only admits people who can edit the page.
  Readers see the published version, as before.
- **Word files.** A specially made Word file could get past the import size limits and make the server run
  out of memory. Only the parts that passed the limits are converted now.
- **Files in a draft.** A file attached while editing stays as private as the draft. Readers, share-link
  guests and visitors to a public page can only list and download the files a published page uses.
- **Paused seats.** A member whose seat is paused loses access at once, including in tabs that are
  already open. They can still export their data, delete their account or leave the workspace.
- **Libraries.** `axios`, `parse5` and `es-toolkit` are updated to versions that fix known vulnerabilities.

### Fixed

- When one person deleted a whole block, such as a table or a diagram, while others had the page open,
  text after that block could be deleted too.
- When several people edited a page together, undo (Ctrl+Z, or `u` in Vim mode) could remove what someone else had just
  written. It now only takes back your own changes.
- A page that had been edited for a long time could show its whole text twice after a tab left open
  reconnected, for example when a computer woke from sleep. Reconnecting no longer duplicates the text.
- A share link stopped opening for everyone once ten people had opened it within a minute. The limit is now 600 per link
  and 120 per address in a minute (`EXCHANGE_RL_LINK_MAX`, `EXCHANGE_RL_IP_MAX`).
- With more than one `collab` server, publishing right after typing could leave out the last edit. Publish now waits
  until it is saved.
- A duplicated page, or one made from a template, used the original page's files, so deleting the original
  for good also deleted the files the new page showed. The new page now gets its own copies. Pages
  duplicated before this update still use the original's files: keep the original, or duplicate it again.
- With Docker Compose, a start or an update could stop halfway with "server is unhealthy" and leave the site
  unreachable, because the server was started before the file store was ready. A first install on a slow machine could
  stop in a similar way, before the database was ready.
- Maintenance commands such as `search-sync` and `erasure-journal-replay` failed unless `OPENFGA_STORE_ID`
  was set, which a default installation does not do. After a restore, for example, search could not be
  rebuilt with the command. `orphan-claim-sweep`, which ends an admin's temporary access to an abandoned
  draft, also reported success without removing that access. If you ran it before, check who can manage
  those drafts.
- If the permission store did not answer while a member was being removed, some of that person's direct
  permissions could stay, and they would apply again if the person came back. Such a removal is now
  retried until it succeeds.
- `search-sync` now prints why an entry could not be indexed, not only how many are left.
- Macros added by extensions did not start in the browser and stayed empty. They now run.
- On a slow device or a very long page, the editor could leave heading link icons, formulas, mentions and struck-out
  links wrong until you typed. It now updates them once it has read the whole page.
- Deleting the page you had open from the sidebar brought you back to the deleted page. You now go to another page.
- When signing out failed, the screen still looked signed out although the session was open. You now stay
  signed in and can try again.
- Copy buttons reported success even when nothing was copied. They now say when a copy fails, and they
  work on a server reached over plain http. Cut in the editor menu keeps the text if it cannot be copied.
- Unlocking a page, lifting page privacy and restoring from the trash could report success while the
  restriction stayed, for example while the permission store was unavailable. They now report an error.
- The members list could crash when a person gained their first role through a group.
- `storage:gc` and `revisions:gc` counted a file as removed even when removing it failed, and could lose
  track of it. They now try again on the next run and exit with an error.
- Restarting Valkey, for example with the server it runs on, signed everybody out. Sessions are now kept in
  Postgres, which stores only a hash of each sign-in cookie.
- Pages exported as HTML had no images in them. The same browser security setting also blocked images in
  print and the PDF preview.
- Exporting a page with one very large image could stop the server for everybody. The size is now checked
  before the file is read.
- When the search engine stopped, the whole site stopped with it. Pages now keep opening, saving and
  publishing, and search says it is unavailable instead of showing no results. Changes made in the
  meantime become searchable once it is back. `/api/readyz` no longer fails when only search is down: watch
  `deps.search` in its answer, or the new `search_up` metric.
- Without a mail server, Wikistead no longer says it emailed an invitation or a link, and tells you what to
  do instead.
- A list of sub-pages or tagged pages stayed empty for readers when the page was published first and made
  public later.
- Pages with an Excalidraw drawing tried to load fonts from an outside server. The browser blocked it, but
  filled its console with errors. The fonts now come only from your own site.
- The close button of a dialog no longer covers its title, callouts are readable in light and dark themes, code
  is readable when the system uses a dark theme, and avatar colours, the date under a title and the Vim cursor look right.
- The browser tab icon can now be seen on a dark tab.
- The editor used a little more memory each time a page with callouts or other `:::` blocks was redrawn, for as long
  as the page stayed open.
- Importing an Obsidian vault or a Notion export put every page at one level. Folders are now kept, a Notion database
  stays under its page with its rows, Notion callouts stay callouts, and notes in Obsidian's `.trash` are left out.
- Obsidian links written with a folder path, to an attached file, inside a table or within the same note were broken
  after an import. They now work, and imported pages no longer show their title twice.
- Obsidian notes that contain `%%` comments are now imported as drafts, because publishing them would show the comments.
  If you imported a vault before this update, search your published pages for `%%`.
- Importing from Confluence, Word or an HTML file keeps code, tables and paragraphs inside lists, and every cell
  of long rows. Anything a page cannot hold is named in the import report.
- Importing a Confluence space keeps its page tree, order and titles, and links between pages work. Comments
  are counted in the report, not mixed into the text.
- Importing a Word file reports comments, page headers and page footers, which are not imported.
- Two code spans with a dollar sign in one paragraph, such as `$HOME` and `$PATH`, lost the text between them
  inside callouts, columns, tabs and table cells, and in the HTML export.
- Editing a table cell could damage what else was in it: mentions, attachment links, formulas, highlights,
  footnote marks and link titles turned into plain text or disappeared. They are now kept, and opening a cell without
  changing it no longer rewrites the table.
- A table written without the outer `|` opened empty in the table editor, and the first edit replaced it. It now opens
  with its content. A `|` inside a cell no longer splits the cell, and column alignment is kept.
- Editing a cell of a `:::table` could delete HTML the table editor cannot show, or break a quote or list around
  a table. Such tables now open as text.
- `<br>` in a table cell is a line break everywhere. It used to show as the text `<br>`.
- Text written with a backslash, such as `1\.` or `\*`, no longer shows the backslash on pages, in exports or in tables.
- Square brackets without a link address, such as `[text]`, no longer disappear in exports and printed pages.
- Comments show bold, italics, code and links as formatting, and a mention shows the person's full name.
- Search results show a page's words as you read them, without Markdown marks, file references or hidden comments.
- The share dialog no longer says a page is published after it was made private elsewhere, and on a phone it
  shows full names.
- Opening `/login` while signed in, or a mistyped settings address, now takes you to a page you can use.
- The toolbar of a drawing or other block on the first line of a page is no longer cut off.
- Counts read naturally in every language, and screen readers announce menu entries as menu items.
- Exporting or printing a code block inside a list or a quote kept only its first line. The page itself
  was not affected.
- With Docker Compose, most documented settings did nothing when they were put in `.env`, because
  `docker-compose.yml` named each one it passed on. Every setting of the
  [reference](https://docs.wikistead.com/reference/environment-variables/) now reaches the server.
- `./install.sh wiki.lan`, or any other name that exists only on your own network, gave a site no browser
  could open. Such a name now gets a certificate from the bundled proxy itself. An IP address is refused
  with an explanation, because attachments need a host name.
- After a change of `POSTGRES_PASSWORD`, `install.sh` waited without end. It now stops and says why. The guide
  has the steps for changing the password.
- With another `OIDC_SECRET_ENC_KEY` than the one the database was used with, the server started and then
  sign-in connections, authenticator codes and webhooks failed one by one. It now refuses to start and says why.
- Running `install.sh` again after setup no longer prints the old setup token, and people who cannot create
  spaces are no longer told to create one.
- A setting left blank, such as `METRICS_PORT=` or `EMAIL_DIGEST_TZ=`, now uses its default. A number setting
  that is not a whole number is refused with a message that names it.
- The bundled proxy sent some security headers twice. They are now sent once.
- The permission store's log no longer contains the ids of share links.
- With Helm, installing an extension larger than about 1 MB failed at the ingress.
- With Helm, a slow database made the migration fail and the pods restart. They now wait for it.
- The documented Helm command could not start, because nothing created the secrets it needs. It now
  includes `secrets.generate=true`.
- The guide gave a PlantUML address that did not work with the apps profile, and a setting for links in
  mail that would have sent them to the wrong host. If you set `WKS_PUBLIC_BASE_URL` yourself following
  it, remove that line.
- When about 20 people saved, renamed or published at the same moment, the API server could stop answering until it was
  restarted.
- A request that ended in an error could make another request on the same database connection find nothing.
- Cutting text while editing a table cell removed the whole table. The same went for copying and cutting in the find
  panel or in a field inside a block. Ctrl+A in a cell now selects that cell, not the page.
- Copying inside a table cell lost whom a mention points to and the title of a link.
- Clicking a link in a table being edited left the page.
- The report of a Notion import counted working links as links that point outside the archive.
- A never-published page told its editors "This page is still empty", even when the draft had text.
- With the Compose proxy, a browser could keep a "not found" answer for a script for a year if it loaded the page during
  an update.

### Changed

- Diagrams, embeds, images and page lists show one animated placeholder while they load, and a message with a
  button to load them again when that fails.
- The images run as an unprivileged user instead of root: uid 1000 for `server` and `collab`, uid 101 for
  `web`. The compose files and the Helm chart also start them with a read-only file system. In the chart,
  `podSecurityContext` and `securityContext` change these settings.
- The images carry the standard OCI labels, including the commit they were built from.

### Removed

- The server image no longer contains four maintenance commands that no released version needs:
  `fga:migrate-editor`, `revisions:backfill`, `revisions:size-backfill` and `tenant:promote`.
- The API and the editing server no longer accept a token issued by your identity provider as a bearer
  token. Signing in through your identity provider is not affected. `OIDC_ISSUER` and `OIDC_JWKS_URI`
  no longer do anything.
- The compose bundle no longer lists `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_REDIRECT_URI`,
  which had no effect. Add an identity provider in the admin console, under "Sign-in methods".
  Keep `OIDC_SECRET_ENC_KEY`: it is still required.

### After you upgrade

Follow [Upgrading](https://github.com/wikistead/wikistead/blob/v0.4.2/docs/self-hosting.md#upgrading),
including the step that downloads the new `docker-compose.yml`. The update applies one
database migration by itself. Everybody has to sign in once after this update. Then, with the server running:

1. Check the page tree once. This only reports:
   `docker compose run --rm server node dist/scripts/page-parents-repair.js`
   With Helm: `kubectl -n <namespace> exec deploy/<release>-server -- node dist/scripts/page-parents-repair.js`
2. If it lists anything under "repair", run the same command again with `--apply`. Review the entries
   marked "report only" yourself: a page that is already public under a private page stays public until
   you change it.
3. Reload any page that was already open in a browser.

A page whose text was already doubled or cut is not changed by the update: restore an earlier version
from its history.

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

