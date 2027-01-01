#!/bin/bash
#
# Long-term memory for Claude Desktop - installer (macOS, Apple silicon).
#
# Safe to run more than once: every step checks first and skips what is already done.
# It never deletes data, never overwrites an existing memory database, and never runs sudo.
#
#   ./install.sh            asks before starting
#   ./install.sh --yes      no questions (for Claude to run)
#
# The last line printed is always either "INSTALL OK" or "INSTALL FAILED: <reason>".
# Exit codes: 0 ok, 1 failed, 3 Homebrew is missing (install it first; see SETUP-FOR-CLAUDE.md).

set -euo pipefail

VERSION="4.0.0"
INSTALL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

# Everything below can be overridden, which is how the test suite runs this script
# against a throwaway database and a sandbox home folder.
BREW="${LTM_BREW:-/opt/homebrew/bin/brew}"
PG_BIN="${LTM_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
PG_HOST="${LTM_PG_HOST:-127.0.0.1}"
PG_PORT="${LTM_PG_PORT:-5432}"
PG_SUPERUSER="${LTM_PG_SUPERUSER:-$(whoami)}"
DB_NAME="${LONGTERM_MEMORY_DB:-longterm_memory}"
EMBED_URL="${LTM_EMBED_URL:-http://127.0.0.1:11434/v1/embeddings}"
EMBED_MODEL="${LTM_EMBED_MODEL:-embeddinggemma}"
APP_DIR="$HOME/Library/Application Support/longterm-memory"
CLAUDE_CONFIG="${LTM_CLAUDE_CONFIG:-$HOME/Library/Application Support/Claude/claude_desktop_config.json}"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"
SKIP_BREW="${LTM_SKIP_BREW:-0}"        # 1 = do not install or start anything with Homebrew
SKIP_LAUNCHD="${LTM_SKIP_LAUNCHD:-0}"  # 1 = write the LaunchAgent files but do not load them

BIN="$APP_DIR/bin/longterm-memory-mcp"
DATABASE_URL="postgresql://ltm_mcp@${PG_HOST}:${PG_PORT}/${DB_NAME}"
STEP="starting"

say()  { printf '%s\n' "$*"; }
step() { STEP="$1"; printf '\n== %s\n' "$1"; }
ok()   { printf '   ok: %s\n' "$*"; }
fail() { trap - EXIT; printf '\nINSTALL FAILED: %s\n' "$*"; exit 1; }

on_exit() {
    local rc=$?
    [ $rc -eq 0 ] || [ $rc -eq 3 ] && return
    if [ "$STEP" = "confirming" ]; then
        printf '\nINSTALL FAILED: not confirmed. Run it in Terminal, or with --yes\n'
    else
        printf '\nINSTALL FAILED: unexpected error during "%s" (exit %s)\n' "$STEP" "$rc"
    fi
}
trap on_exit EXIT

psql_owner() { "$PG_BIN/psql" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" -v ON_ERROR_STOP=1 -qAt "$@"; }

# ---------------------------------------------------------------------------
check_mac() {
    step "Checking this Mac"
    [[ "$(uname -s)" == "Darwin" ]] || fail "this installer is for macOS only"
    [[ "$(uname -m)" == "arm64" ]]  || fail "this version needs an Apple-silicon Mac (M1 or newer); this one is $(uname -m)"
    local major; major="$(sw_vers -productVersion | cut -d. -f1)"
    [ "$major" -ge 14 ] || fail "macOS 14 or newer is needed; this Mac has $(sw_vers -productVersion)"
    local free_gb; free_gb="$(df -g "$HOME" | awk 'NR==2 {print $4}')"
    [ "$free_gb" -ge 10 ] || fail "at least 10 GB of free disk space is needed; there is ${free_gb} GB"
    # 8 GB is enough: the measured idle cost is about 200 MB (database plus memory server);
    # expect about 1.2 GB more while the search model is loaded (not yet measured; it unloads when idle).
    local ram_gb; ram_gb=$(( $(sysctl -n hw.memsize) / 1073741824 ))
    [ "$ram_gb" -ge 8 ] || fail "at least 8 GB of memory (RAM) is needed; this Mac has ${ram_gb} GB"
    ok "macOS $(sw_vers -productVersion), Apple silicon, ${ram_gb} GB memory, ${free_gb} GB free"
}

check_homebrew() {
    [ "$SKIP_BREW" = 1 ] && return 0
    step "Checking Homebrew"
    if [ ! -x "$BREW" ]; then
        printf '\nINSTALL NEEDS HOMEBREW: install Homebrew first (https://brew.sh), then run this again.\n'
        exit 3
    fi
    ok "$("$BREW" --version | head -1)"
}

install_packages() {
    [ "$SKIP_BREW" = 1 ] && return 0
    step "Installing the database and the search engine (a few minutes)"
    local pkg
    for pkg in postgresql@17 pgvector ollama; do
        if "$BREW" list --versions "$pkg" >/dev/null 2>&1; then
            ok "$pkg already installed"
        else
            "$BREW" install "$pkg" || fail "Homebrew could not install $pkg"
            ok "$pkg installed"
        fi
    done

    # Port 5432 already in use by something that is NOT Homebrew's postgresql@17 means
    # another database (Postgres.app, another version). Never fight it: stop and explain.
    if ! "$BREW" services list | grep -qE '^postgresql@17[[:space:]]+started' \
       && lsof -nP -iTCP:"$PG_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
        fail "another database is already running on port $PG_PORT; ask whoever set up this Mac before continuing"
    fi
    "$BREW" services start postgresql@17 >/dev/null 2>&1 || true
    "$BREW" services start ollama >/dev/null 2>&1 || true
}

wait_for_services() {
    step "Waiting for the database and the search engine to start"
    local i
    for i in $(seq 1 30); do
        "$PG_BIN/pg_isready" -h "$PG_HOST" -p "$PG_PORT" -q && break
        sleep 1
    done
    "$PG_BIN/pg_isready" -h "$PG_HOST" -p "$PG_PORT" -q || fail "the database did not start within 30 seconds"
    ok "database is accepting connections"

    [ "$SKIP_BREW" = 1 ] && return 0
    for i in $(seq 1 30); do
        curl -fsS -m 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1 && break
        sleep 1
    done
    curl -fsS -m 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1 || fail "the search engine (Ollama) did not start within 30 seconds"
    if /opt/homebrew/bin/ollama list 2>/dev/null | grep -q "^${EMBED_MODEL}"; then
        ok "search model $EMBED_MODEL already downloaded"
    else
        say "   downloading the search model $EMBED_MODEL (about 620 MB)..."
        /opt/homebrew/bin/ollama pull "$EMBED_MODEL" || fail "could not download the search model $EMBED_MODEL"
        ok "search model downloaded"
    fi
}

create_database() {
    step "Creating the memory database"
    if [ "$(psql_owner -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '$DB_NAME'")" = "1" ]; then
        ok "database $DB_NAME exists"
    else
        "$PG_BIN/createdb" -h "$PG_HOST" -p "$PG_PORT" -U "$PG_SUPERUSER" "$DB_NAME" || fail "could not create database $DB_NAME"
        ok "database $DB_NAME created"
    fi

    local has_tables kit_version
    has_tables="$(psql_owner -d "$DB_NAME" -c "SELECT to_regclass('public.observations') IS NOT NULL")"
    if [ "$has_tables" = "f" ]; then
        psql_owner -d "$DB_NAME" -f "$INSTALL_DIR/sql/schema.sql" >/dev/null || fail "could not create the memory tables"
        ok "memory tables created"
    else
        # Two queries, not one: Postgres resolves every table a query names before running
        # it, so "schema_version exists AND has kit_1" errors when the table is missing.
        kit_version="f"
        if [ "$(psql_owner -d "$DB_NAME" -c "SELECT to_regclass('public.schema_version') IS NOT NULL")" = "t" ]; then
            kit_version="$(psql_owner -d "$DB_NAME" -c "SELECT EXISTS (SELECT 1 FROM schema_version WHERE version = 'kit_1')")"
        fi
        # An older layout is someone's real memories in a shape this version does not
        # know. Leave it exactly as it is.
        [ "$kit_version" = "t" ] || fail "an older memory database ($DB_NAME) already exists on this Mac; it was left untouched. Upgrading older versions is not supported yet"
        ok "memory tables already exist (left untouched)"
    fi

    psql_owner -d "$DB_NAME" -f "$INSTALL_DIR/sql/06_create_mcp_role.sql" >/dev/null || fail "could not create the restricted database account"
    # The role file ships a placeholder password. Replace it with a random one nobody
    # keeps: Homebrew's PostgreSQL trusts local connections, so the memory server never
    # sends a password, and what protects the memories is what this role is ALLOWED to
    # do (it cannot delete, truncate or change the schema), not a secret.
    psql_owner -d "$DB_NAME" -c "ALTER ROLE ltm_mcp PASSWORD '$(openssl rand -hex 24)'" >/dev/null
    [ "$(psql_owner -d "$DB_NAME" -c "SELECT has_table_privilege('ltm_mcp','public.observations','DELETE')")" = "f" ] \
        || fail "the restricted account can delete memories; refusing to continue"
    ok "restricted account ready (it cannot delete memories)"
}

install_files() {
    step "Installing the memory server"
    local src=""
    if [ -x "$INSTALL_DIR/bin/longterm-memory-mcp" ]; then
        src="$INSTALL_DIR/bin/longterm-memory-mcp"                 # release download
    elif [ -x "$INSTALL_DIR/pg-memory-mcp/dist/longterm-memory-mcp" ]; then
        src="$INSTALL_DIR/pg-memory-mcp/dist/longterm-memory-mcp"  # developer build
    else
        fail "the memory server program is missing from this download (expected bin/longterm-memory-mcp)"
    fi
    mkdir -p "$APP_DIR/bin" "$APP_DIR/backups" "$APP_DIR/scripts" "$HOME/Library/Logs"
    cp "$src" "$BIN.new" && chmod 755 "$BIN.new" && mv -f "$BIN.new" "$BIN"
    cp "$INSTALL_DIR/scripts/backup_longterm_memory.sh" "$APP_DIR/scripts/"
    ok "installed to $APP_DIR"
}

write_agent() {
    # $1 label, $2 ProgramArguments XML, $3 schedule XML
    local label="$1" plist="$LAUNCH_AGENTS_DIR/$1.plist"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$label</string>
    <key>ProgramArguments</key>
    <array>
$2
    </array>
$3
    <key>EnvironmentVariables</key>
    <dict>
        <key>DATABASE_URL</key><string>$DATABASE_URL</string>
        <key>LTM_EMBED_URL</key><string>$EMBED_URL</string>
        <key>LTM_EMBED_MODEL</key><string>$EMBED_MODEL</string>
        <key>LONGTERM_MEMORY_DB</key><string>$DB_NAME</string>
        <key>LONGTERM_MEMORY_PORT</key><string>$PG_PORT</string>
    </dict>
    <key>StandardOutPath</key><string>$HOME/Library/Logs/$label.log</string>
    <key>StandardErrorPath</key><string>$HOME/Library/Logs/$label.log</string>
</dict>
</plist>
EOF
    plutil -lint "$plist" >/dev/null || fail "wrote an invalid background-job file: $plist"
    if [ "$SKIP_LAUNCHD" != 1 ]; then
        launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
        launchctl bootstrap "gui/$(id -u)" "$plist" || fail "could not start the background job $label"
    fi
}

setup_background_jobs() {
    step "Setting up daily backups and search upkeep"
    mkdir -p "$LAUNCH_AGENTS_DIR"
    write_agent "com.longtermmemory.backup" \
"        <string>/bin/bash</string>
        <string>$APP_DIR/scripts/backup_longterm_memory.sh</string>" \
"    <key>StartCalendarInterval</key>
    <dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>"
    write_agent "com.longtermmemory.embeddings" \
"        <string>$BIN</string>
        <string>embed-backlog</string>" \
"    <key>StartInterval</key><integer>3600</integer>
    <key>RunAtLoad</key><true/>"
    ok "backups daily at 3:00, kept 14 days; search upkeep hourly"
}

connect_claude_desktop() {
    step "Connecting Claude Desktop"
    [ -d /Applications/Claude.app ] || say "   note: Claude Desktop is not in /Applications yet; the connection is saved for when it is installed"
    mkdir -p "$(dirname "$CLAUDE_CONFIG")" "$APP_DIR/backups"
    if [ -f "$CLAUDE_CONFIG" ]; then
        cp "$CLAUDE_CONFIG" "$APP_DIR/backups/claude_desktop_config.$(date +%Y%m%d-%H%M%S).json"
    else
        printf '{}\n' > "$CLAUDE_CONFIG"
    fi
    plutil -extract mcpServers raw "$CLAUDE_CONFIG" >/dev/null 2>&1 \
        || plutil -insert mcpServers -json '{}' "$CLAUDE_CONFIG" \
        || fail "could not read Claude Desktop's settings file ($CLAUDE_CONFIG); it was backed up and left unchanged"
    local entry
    entry=$(printf '{"command":"%s","args":[],"env":{"DATABASE_URL":"%s","LTM_EMBED_URL":"%s","LTM_EMBED_MODEL":"%s"}}' \
        "$BIN" "$DATABASE_URL" "$EMBED_URL" "$EMBED_MODEL")
    plutil -replace mcpServers.longterm-memory -json "$entry" "$CLAUDE_CONFIG" || fail "could not add memory to Claude Desktop's settings"
    [ "$(plutil -extract mcpServers.longterm-memory.command raw "$CLAUDE_CONFIG")" = "$BIN" ] \
        || fail "Claude Desktop's settings did not keep the memory entry"
    ok "Claude Desktop will load the memory tools the next time it starts"
}

run_selftest() {
    step "Testing everything together"
    # Judge the self-test by its final line, never by its exit code alone: a server binary
    # that does not know the word "selftest" starts as a normal MCP server instead, reads
    # an empty stdin and exits 0 having tested nothing (caught in the sandbox test).
    local out
    out="$(DATABASE_URL="$DATABASE_URL" LTM_EMBED_URL="$EMBED_URL" LTM_EMBED_MODEL="$EMBED_MODEL" "$BIN" selftest </dev/null 2>&1)" || true
    printf '%s\n' "$out" | sed 's/^/   /'
    [ "$(printf '%s\n' "$out" | tail -1)" = "SELFTEST OK" ] || fail "the self-test did not pass (see the lines above)"
}

main() {
    say "Long-term memory for Claude Desktop, installer $VERSION"
    say "This installs: a local database (PostgreSQL 17 + pgvector), a local search engine"
    say "(Ollama + $EMBED_MODEL), the memory server for Claude Desktop, daily backups."
    say "Everything stays on this Mac."
    say ""

    STEP="confirming"
    local yes_flag=0
    [[ "${1:-}" == "--yes" ]] && yes_flag=1

    if [[ "${LONGTERM_MEMORY_ASSUME_YES:-}" == "1" || "${yes_flag:-0}" == "1" ]]; then
        REPLY="y"
    elif [[ -t 0 ]]; then
        read -p "Continue with installation? (y/N): " -n 1 -r
        echo ""
    elif [[ -c /dev/tty ]]; then
        if ! read -p "Continue with installation? (y/N): " -n 1 -r </dev/tty; then
            echo -e "${RED}Unable to read confirmation from /dev/tty.${NC}" >&2
            echo "Download and run install.sh directly, or set LONGTERM_MEMORY_ASSUME_YES=1 to confirm non-interactively." >&2
            exit 1
        fi
        echo ""
    else
        echo -e "${RED}Unable to prompt for installation confirmation.${NC}" >&2
        echo "Download and run install.sh directly, or set LONGTERM_MEMORY_ASSUME_YES=1 to confirm non-interactively." >&2
        exit 1
    fi

    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        say "Installation cancelled. Nothing was changed."
        trap - EXIT
        exit 0
    fi

    check_mac
    check_homebrew
    install_packages
    wait_for_services
    create_database
    install_files
    setup_background_jobs
    connect_claude_desktop
    run_selftest

    trap - EXIT
    printf '\nNext: quit and reopen Claude Desktop, then ask Claude what it can remember.\n'
    printf '\nINSTALL OK\n'
}

RED=""; NC=""

# Run main when executed, but not when sourced.
# BASH_SOURCE[0] is UNSET when the script is piped to bash (curl ... | bash), so a bare
# `[[ "${BASH_SOURCE[0]}" == "${0}" ]]` is false there and main never runs - which is why
# the advertised one-command install silently did nothing. Falling back to $0 makes the
# piped case compare "bash" to "bash" and run, while a sourced file still compares its
# own path to the shell's $0 and correctly does not.
if [[ "${BASH_SOURCE[0]:-$0}" == "${0}" ]]; then
    main "$@"
fi
