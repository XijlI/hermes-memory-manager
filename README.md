# Memory Manager (Hermes plugin)

A Hermes Desktop page for manually editing the two things the agent writes for itself, with no in-chat approval step:

- **Memory** — the built-in `MEMORY.md` / `USER.md` entry by entry (the `§`-delimited store the `memory` tool uses).
- **Learned skills** — the skills Hermes created itself (`created_by: agent` or `learn` in `skills/.usage.json`): `SKILL.md` plus its support files under `references/`, `scripts/`, `templates/`, …; create / archive / restore / delete.

It is a **unified package**: the agent half (`plugin.yaml`, `__init__.py`, `dashboard/plugin_api.py`) exposes a REST backend at `/api/plugins/memory-manager/`, and the desktop half (`desktop/plugin.js`) contributes a route (`/memory-manager`), a sidebar nav entry ("Memory Manager") and a ⌘K command. `register()` registers **no tools or hooks** — the agent gets no write path through this plugin; the UI talks to the gatekept REST routes as the user.

## Screenshots

**Memory** — edit the built-in `MEMORY.md` / `USER.md` entry by entry, with the character gauge and the History dialog for restoring backups:

![Memory Manager — Memory tab](docs/screenshots/memory.png)

**Learned skills** — browse the skills Hermes created itself, edit `SKILL.md` and its support files with a live Markdown preview in Split mode:

![Memory Manager — Learned skills tab](docs/screenshots/learned-skills.png)

## Install

Requires Hermes >= 0.21 with the native Desktop app. The repository root is the plugin directory.

```bash
hermes plugins install XijlI/hermes-memory-manager --enable
# or from a local clone / copy:
#   place the folder at <HERMES_HOME>/plugins/memory-manager and run
#   HERMES_HOME="<profile home>" hermes plugins enable memory-manager
```

Then in Hermes Desktop: ⌘K → **Reload desktop plugins**, open **Capabilities → Plugins**, and switch **Memory Manager → Desktop** on (a unified package's desktop half is opt-in). The rail then shows a notebook icon below Artifacts, and ⌘K → **Open Memory Manager** opens the page.

## Profiles

The two halves have different scopes:

- The **agent half** (the REST backend) is installed and enabled **per profile**, under `<profile>/plugins/memory-manager/`. A request from the page runs only where the plugin is enabled in the profile the Desktop window is focused on; otherwise the gateway answers 404 and the page says the plugin is not enabled in that profile.
- The **desktop half** (`desktop/plugin.js`) is **app-wide**: Hermes Desktop copies it once to `<root>/desktop-plugins/memory-manager/` (with a `.hermes-package.json` marker), so the page, the rail entry and the ⌘K command appear in every profile once you switch **Memory Manager → Desktop** on.

Each profile reads and writes only its own files — `$HERMES_HOME/memories/`, `$HERMES_HOME/skills/` and `$HERMES_HOME/plugin-data/memory-manager/` for the focused profile (the built-in `default` profile lives at the Hermes root, `%LOCALAPPDATA%\hermes` on Windows / `~/.hermes` elsewhere; named profiles live under `profiles/<name>`, one directory deeper). Switching the focused profile in Desktop re-queries the page against that profile.

To use the page in another profile, install or enable the plugin there too:

```bash
hermes -p <profile> plugins install XijlI/hermes-memory-manager --enable
# already present in that profile's plugins folder:
hermes -p <profile> plugins enable memory-manager
```

`-p default` selects the built-in profile (the Hermes root). In Desktop, **Capabilities → Plugins** has the same switch per profile.

## Disclosure (what it reads and writes)

No network calls, no shell commands, no credentials, no telemetry, no background processes, and it registers no tools or hooks. Everything below happens only in the active profile's own Hermes home, and only on your click in the page:

- **Reads** `$HERMES_HOME/memories/MEMORY.md` and `USER.md`; `$HERMES_HOME/skills/**` (`SKILL.md` plus support files, and `.archive/**` when "Show archived" is on); `$HERMES_HOME/skills/.usage.json`; the `memory:` section of the profile's `config.yaml` (char limits / enabled flags); and the desktop-page files it ships.
- **Writes** only when you edit, save, archive, restore, delete or create something in the page: the `MEMORY.md` / `USER.md` entries you save (or restore from History); the skill file you save; a new `$HERMES_HOME/skills/<category>/<name>/SKILL.md`; archive moves between `skills/` and `skills/.archive/`; permanent deletion of an archived skill folder; and its `skills/.usage.json` record (state / provenance fields, or a new record with `created_by: learn` for a skill created in the page).
- **Backups**: before every memory write the previous raw bytes are copied to `$HERMES_HOME/plugin-data/memory-manager/backups/memory/<target>/` (last 20 kept), and before every skill-file write the previous file goes to `$HERMES_HOME/plugin-data/memory-manager/backups/skills/` (last 10 per skill). Locks taken: the existing `<file>.lock` sidecar next to memory files, `skills/.usage.json.lock`, and a per-skill lock in `$HERMES_HOME/plugin-data/memory-manager/locks/`.
- **Does not touch** `SOUL.md`, session databases, external skill directories (`skills.external_dirs`), hub-installed or bundled skills (filtered out of the list; the read-only skill detail/file views can still open any folder under `$HERMES_HOME/skills/`), external memory providers, or files outside `$HERMES_HOME/memories/`, `$HERMES_HOME/skills/` and `$HERMES_HOME/plugin-data/memory-manager/`.

## Layout

```
memory-manager/
  plugin.yaml               manifest (provides_tools: [] / provides_hooks: [])
  __init__.py               register(ctx): evicts the cached core module, nothing else
  dashboard/
    manifest.json           api: "plugin_api.py", hidden dashboard tab
    plugin_api.py           FastAPI router mounted at /api/plugins/memory-manager/
    core.py                 pure logic: memory store + learned-skill store
  desktop/
    plugin.js               Desktop page (plain ESM, jsx() from react/jsx-runtime)
  docs/
    screenshots/            README screenshots (memory.png, learned-skills.png)
  tests/
    test_core.py            unittest: core + API round-trips on a throwaway HERMES_HOME
    desktop.test.mjs        jsdom smoke test of the Desktop page (React + SDK shim)
    sdk-shim.mjs            test-only @hermes/plugin-sdk stand-in
    run-desktop-test.sh     bundles plugin.js with esbuild against the shim and runs the test
```

## How the halves are wired

The package is installed in a profile's plugin directory:

```
<HERMES_HOME>/plugins/memory-manager/
```

`HERMES_HOME="<profile home>" hermes plugins enable memory-manager` adds it to `plugins.enabled` for that home (the REST routes then load). Desktop copies `<profile>/plugins/<id>/desktop/` → `<hermes root>/desktop-plugins/<id>/` with a `.hermes-package.json` marker automatically (`reconcileUnifiedDesktopHalves` in Electron; the webapp/host equivalent is `hermes_cli.desktop_plugin_halves.reconcile_desktop_halves_report(root, root/desktop-plugins)`). A marker-bearing half defaults to off, which is why the Desktop switch above must be turned on once.

## Behaviour & safety

Memory (`core.py`)

- The file is split on the full `"\n§\n"` delimiter (a bare `§` inside an entry survives), leading BOM stripped, CRLF normalised, duplicates collapsed like Hermes' load.
- Writes take the same `MEMORY.md.lock` / `USER.md.lock` sidecar Hermes uses, re-read the file under that lock, verify the caller's `base_sha` (sha256 of the raw bytes loaded by the page) and replace the file atomically (`os.replace`). A concurrent write from the memory tool therefore yields a 409 "changed on disk" instead of a silent overwrite.
- Limits come from `memory.memory_char_limit` / `memory.user_char_limit` in the profile config (defaults 2200 / 1375). A save may shrink an over-limit file; a save that grows it past the limit is refused, matching the memory tool.
- Every write snapshots the previous raw bytes under `plugin-data/memory-manager/backups/memory/<target>/<utc-stamp>.md` (last 20 kept). The page's **History** dialog lists them and can restore one (backing up the current bytes first).

Learned skills

- Listed from `skills/**/SKILL.md` (plus `skills/.archive/**` when "Show archived" is on), filtered to `.usage.json` records with `created_by` ∈ {`agent`, `learn`}. Record state, counts and timestamps come from `.usage.json`.
- Markdown files (`SKILL.md`, `references/*.md`) get an `Edit | Split | Preview` toggle (default Split): the right-hand pane live-renders the editor content — unsaved edits included — through the Desktop SDK's `MessageTextContent` (its chat markdown pipeline: headings, tables, code highlighting, KaTeX). Rendering runs with `media: false, previewOnly: true`, so images and links in a skill file stay inert text instead of resolving files or opening external URLs. In Split mode both panes have the same fixed height (460 px) and their scroll positions are linked proportionally in both directions (the programmatic scroll event of the driven pane is swallowed so the two panes never fight).
- Edits are confined to the skill's own folder: relative paths only, no `.`/`..`/hidden segments, symlink escapes and binaries/>1 MB files are refused. Writes use a per-skill lock, a `base_sha` conflict check and a rolling backup under `plugin-data/memory-manager/backups/skills/`.
- If a `SKILL.md` edit renames the frontmatter `name`, the `.usage.json` record is moved to the new key so the skill stays listed (refused with a message if that name is already taken).
- **New skill** writes `skills/<category>/<name>/SKILL.md` from the Hermes house template and registers it with `created_by: learn`.
- **Archive** moves the folder to `skills/.archive/<name>` (flattened, timestamp suffix on collision) and sets `state: archived` + `archived_at` in `.usage.json`, mirroring `hermes curator archive`. **Restore** moves it back to `skills/<name>` and sets `state: active`. **Delete permanently** exists only for archived skills and also drops the usage record.
- Line endings are shown as LF in the editor; saves write LF (Hermes reads either). The sha is always over the raw file bytes on disk, so CRLF/BOM files still conflict-detect correctly.

Editing memory or a skill on disk does not change a chat that is already open: the system prompt (memory) and loaded skill bodies are snapshotted. The page notes this; changes apply to new sessions / after `/reload-skills` or compaction.

## REST routes (all under `/api/plugins/memory-manager`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/memory` | `{provider, targets: {memory, user}}` state (entries, sha256, limits, mtime, flags) |
| PUT | `/memory/{target}` | `{entries, base_sha}` → new state |
| GET | `/memory/{target}/backups` | recent backups `{name, size, mtime}` |
| POST | `/memory/{target}/backups/restore` | `{name}` → new state |
| GET | `/skills?archived=0\|1` | learned skills list |
| POST | `/skills` | `{name, description, category?, content?}` → detail |
| GET | `/skills/detail?dir=` | metadata + file list |
| GET | `/skills/file?dir=&path=` | `{content, sha256, editable, reason?}` |
| PUT | `/skills/file` | `{dir, path, content, base_sha}` → file payload |
| POST | `/skills/archive`, `/skills/restore`, `/skills/delete` | `{dir}` |

Errors are `HTTPException(status_code, detail)` with a user-readable `detail`: 400 for validation/limit, 404 missing target, 409 conflict/name clash.

## Tests

```bash
cd <plugin dir>
python -m unittest discover -s tests -v     # Hermes' Python (needs fastapi for the API section)
bash tests/run-desktop-test.sh              # needs apps/desktop node_modules (react, react-dom, jsdom, esbuild)
hermes plugins validate <plugin dir>
hermes plugins doctor <plugin dir>
```

`run-desktop-test.sh` finds Hermes Desktop automatically under `%LOCALAPPDATA%/hermes/hermes-agent/apps/desktop` (Windows) or `~/.hermes/hermes-agent/apps/desktop`; set `HERMES_DESKTOP_APP=/path/to/hermes-agent/apps/desktop` to point it elsewhere. The test writes a temporary bundle + test file inside that `apps/desktop` directory and removes both when it exits.

All backend/API tests run against a throwaway `HERMES_HOME`; they never touch the real profile. The desktop smoke test uses a shimmed `@hermes/plugin-sdk` (see `tests/sdk-shim.mjs`) in jsdom.
