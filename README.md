# Terminal OpenCode Dashboard

Watch local OpenCode sessions across projects in one terminal. See which
sessions are running, which finished while you were away, and how much
context each one is using. Favorite a session to keep it in sight.

## Run

From the repository root, with an OpenCode v2 server already running:

```sh
./dashboard                 # Discover local servers, show shortcuts
./dashboard --no-legend     # Start with more room for sessions
./dashboard --help
```

Press **`?`** to hide or restore the shortcuts for this run. The legend
stays at the bottom as you resize the terminal. In small panes it shrinks
to a hint or disappears to keep the selection visible. The next launch
shows it again by default.

**Requirements:** Linux, Node.js 22+, Bash, `realpath`, and a UTF-8 terminal.
Automatic discovery uses `ss` (iproute2) and readable same-user `/proc` entries.
No npm install or build step. The session API was checked against OpenCode 2.6.4.

To make `dashboard` available elsewhere, run this from the repository root
if `~/.local/bin` is on your `PATH`:

```sh
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dashboard" "$HOME/.local/bin/dashboard"
```

If that name is already taken, choose a different link name rather than
overwriting an existing command.

## Keyboard

| Key | Action |
| --- | --- |
| `↑` / `↓` | Select a session or directory heading |
| `PgUp` / `PgDn` | Page through the list and long wrapped titles |
| `Enter` or `Ctrl+X` | Acknowledge a finished session locally |
| `f` / `F` | Add or remove a favorite |
| `b`, then `↑` / `↓` | Move a session within its section, or move a section by its heading. Press `b` or `Esc` to drop |
| `r` / `R` or `Ctrl+→` | Edit the **OpenCode** title. Backspace removes characters, `Enter` saves |
| `d` / `D` twice | Hide the session **only in this dashboard** |
| `Ctrl+R` | Reset ordering and show hidden sessions; keep favorites |
| `→` twice | Request compaction in OpenCode. A lavender flash means accepted, not finished |
| `←` twice | Reveal **Fork**, then create an OpenCode session with the full history. A lavender flash confirms success |
| **`Ctrl+D` twice** | **Permanently delete the session and its children from OpenCode** |
| `Esc` | Cancel a confirmation or rename, or leave reorder mode |
| `?` | Toggle the shortcut legend |
| `q` or `Ctrl+C` | Quit (`q` types a letter while editing a title) |

For double presses, release and press again within two seconds. Moving to
another row or waiting cancels the prompt. Reset cannot undo a rename,
compaction or deletion.

## Reading the list

The dashboard groups all top-level sessions returned by connected servers by
directory, with no date cutoff. Hidden sessions stay hidden across restarts
until `Ctrl+R`. Favorites stay in their original directory and also appear under
**Favorite** across restarts. The two rows have independent ordering but
refer to the same session.

A new fork appears directly below its source. Forking from **Favorite**
also adds the new session to **Favorite**. Forking from the directory
doesn't automatically favorite the new session.

- **Green** means running. **Blue** means a run ended, not necessarily
  successfully. Acknowledging it turns the dot **gray** (idle).
- A **`?`** status means activity is uncertain. Check the `STALE` header
  before acting. A disconnect alone does not count as completion.
- The right column is context usage from the latest eligible assistant step,
  not cumulative billing. `1.2K` means about 1,200 tokens. `-` means unknown.
  The dashboard checks up to eight recent messages per session as it
  comes into view, then follows server events. Noninteractive output seeds
  only the first 50 sessions in priority order.

Set `NO_COLOR=1` for monochrome output. With `TERM=dumb` or output redirected
to a pipe, the dashboard streams plain snapshots without interactive controls
or a footer. Use `Ctrl+C` to stop the stream.

## Connecting

Discovery only accepts same-user loopback listeners running the same
executable as `~/.opencode/bin/opencode`. For a different installation,
point to the **trusted executable**, not a wrapper:

```sh
DASHBOARD_OPENCODE_BIN=/absolute/path/to/opencode ./dashboard
```

For standalone servers the dashboard reads `OPENCODE_PASSWORD` from the
verified process environment. For the shared service it requests credentials
from the CLI after matching the service address. It doesn't start a server.

To bypass discovery, select one trusted server explicitly:

```sh
./dashboard http://127.0.0.1:4096
./dashboard --no-legend 'http://[::1]:4096'
```

Use the port your server listens on. If required, supply `OPENCODE_PASSWORD`
through the environment. Only use an endpoint you trust: this mode skips
process ownership checks. Remote addresses and HTTP redirects are not supported.

## Sound and local data

Interactive sessions can chime on completion using `paplay` and
`/usr/share/sounds/freedesktop/stereo/complete.oga`. Missing audio support
is silent. Adjust the chime from another terminal without changing system volume:

```sh
./dashboard volume       # Current setting, initially the player's default
./dashboard volume 50    # 0–100; applies at the next chime
./dashboard volume 0     # Mute
```

View preferences, chime volume and tracked jobs live under
`$XDG_STATE_HOME/terminal-opencode-dashboard/` (normally
`~/.local/state/terminal-opencode-dashboard/`). They are not stored in the checkout.

In discovery mode, one dashboard can publish completion events on a private
Linux socket at `$XDG_RUNTIME_DIR/terminal-opencode-dashboard/events.sock`.
Events include session and project IDs and labels. Other processes running
as your user can read this feed. Single-server mode doesn't publish it.

### Track a background command

```sh
./dashboard track ses_example -- python3 script.py --input "my file.txt"
```

Replace `ses_example` with a known session ID. The wrapper starts a detached
command with no terminal input and prints its job directory. Registration
doesn't mean success. The dashboard shows the command's status separately
from the agent's. Only the direct foreground command is tracked.

Both output streams go to `output.log` under the job directory. Logs may
contain sensitive data. They aren't automatically removed. Closing the
dashboard doesn't stop jobs; remove old job directories after commands exit.

## Tests

```sh
node --test *.test.mjs
```

Tests use local fixtures, temporary state and fake OpenCode servers. No
running OpenCode instance is needed.
