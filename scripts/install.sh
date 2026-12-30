#!/usr/bin/env bash
#
# One-command installer for the dsh "balbes" profile (Stage 2: server + admin).
#
# Entry point pinned by docs/runbooks/stage2-vps.md:
#
#   curl -fsSL https://raw.githubusercontent.com/mdikarev/dsh-balbes-server/main/scripts/install.sh | bash
#
# Provisions the environment (Node >= 22 via NodeSource, pnpm, git), ensures the
# global @deepseek-ai/dsh CLI (never patched or edited — dsh is a dependency,
# not a fork): installs the version pinned in scripts/engine-version.txt when
# dsh is absent, and updates it to that pin (reinstalling with sudo, and
# refreshing the stale profile mirror) when an already installed dsh differs.
# So re-running this installer updates repo, engine and service in one command.
# Then builds the workspace packages
# (dsh-balbes-host,
# dsh-balbes-contracts, dsh-balbes-workspaces, dsh-balbes-git,
# dsh-balbes-models, dsh-balbes-sessions, dsh-balbes-telegram,
# dsh-balbes-memory, dsh-balbes-memory-context, dsh-balbes-memory-admin,
# the admin SPA),
# syncs
# profiles/balbes from the repository into $DSH_HOME/profiles, copies the
# built host and the workspaces, git, models, sessions, telegram, memory,
# memory context and memory admin plugins into
# the profile, deploys the built
# admin UI, stores the DeepSeek API key in
# $DSH_HOME/.credentials.yaml only when DEEPSEEK_API_KEY is set (normally the
# key is configured in the admin UI, section "Модели"), generates the admin
# account
# ($DSH_HOME/admin-auth.json, printed once), writes the dsh-balbes systemd
# unit (enabled + restarted on every run, so an update takes effect at once),
# health-checks the service, and prints the summary with the admin UI address
# and the manual smoke commands. Safe to re-run: every step is an idempotent
# update.
#
# Honored environment:
#   DEEPSEEK_API_KEY     optional key pre-seed; when unset set the key later in the admin UI
#   DSH_HOME             dsh data dir (default: $HOME/.dsh)
#   DSH_BALBES_REPO_DIR  repo checkout dir (default: $HOME/dsh-balbes-server)
#
# Target: Ubuntu with a sudo-capable user (see runbook "Требования"). Base
# bundles are never pnpm-installed here — the npm registry serves stale broken
# @deepseek-ai/dsh-* versions; bundles resolve from the dsh install mirror at
# profile load time.

set -euo pipefail

# --- configuration ------------------------------------------------------------

REPO_URL="https://github.com/mdikarev/dsh-balbes-server"
REPO_DIR="${DSH_BALBES_REPO_DIR:-$HOME/dsh-balbes-server}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
CREDENTIALS_FILE="$DSH_HOME/.credentials.yaml"
PROFILE_NAME="balbes"
ADMIN_AUTH_FILE="$DSH_HOME/admin-auth.json"
UI_DIR="$DSH_HOME/balbes/ui"
SERVICE_NAME="dsh-balbes"
BALBES_PORT="${BALBES_PORT:-8080}"
RESET_ADMIN_PASSWORD=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --reset-admin-password) RESET_ADMIN_PASSWORD=1 ;;
        *) die "unknown option: $1 (supported: --reset-admin-password)" ;;
    esac
    shift
done
# dsh 0.4.0's engines.node is ^24.22.3 || >=26.13.1. NodeSource's 24.x line
# installs the latest 24.x LTS, so the minimum the installer checks is the
# exact 24.22.3 floor; Node 25 is not supported by dsh at all.
NODE_MAJOR_MIN=24
NODESOURCE_SETUP_URL="https://deb.nodesource.com/setup_${NODE_MAJOR_MIN}.x"

# The single source of the pinned @deepseek-ai/dsh version. Resolved next to
# THIS script so a checkout-based run reads the repo it lives in. A piped run
# (`curl ... | bash`) has no BASH_SOURCE and therefore no file on disk;
# read_engine_version() then falls back to the repo checkout at $REPO_DIR
# (ensure_repo runs before ensure_dsh, so that checkout exists by then).
ENGINE_VERSION_FILE=""
if [[ -n "${BASH_SOURCE[0]:-}" ]]; then
    ENGINE_VERSION_FILE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/engine-version.txt"
fi

# --- small helpers ------------------------------------------------------------

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }

# run_priv ARG... — run ARG with root privileges: sudo when non-root, plain
# when already root. The documented path is a non-root sudo user; running as
# root also works (npm -g then installs into the root prefix directly).
run_priv() {
    if [[ "$(id -u)" -eq 0 ]]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "$@"
    else
        die "sudo is required for privileged steps (running as $(id -un))"
    fi
}

# run_pipe ARG... — run stdin through ARG with root privileges, keeping the
# environment under sudo: `curl -fsSL URL | run_pipe bash -` behaves as the
# runbook's `curl ... | sudo -E bash -` (plain `bash -` when already root).
run_pipe() {
    if [[ "$(id -u)" -eq 0 ]]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo -E "$@"
    else
        die "sudo is required for privileged steps (running as $(id -un))"
    fi
}

APT_UPDATED=0
# apt_install PKG — install one apt package when its binary is missing.
apt_install() {
    local pkg="$1"
    if command -v "$pkg" >/dev/null 2>&1; then
        return 0
    fi
    if [[ "$APT_UPDATED" -eq 0 ]]; then
        info "Running apt-get update (first missing apt package)..."
        run_priv apt-get update
        APT_UPDATED=1
    fi
    run_priv apt-get install -y "$pkg"
    hash -r
}

# yaml_quote VALUE — render VALUE as a double-quoted YAML scalar (escapes
# backslashes and double quotes), safe for arbitrary printable key material.
yaml_quote() {
    local s="${1:-}"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    printf '"%s"' "$s"
}

# --- credentials file ($DSH_HOME/.credentials.yaml) ---------------------------
#
# Layout verified against @deepseek-ai/dsh-credentials-local: a version-1 YAML
# document whose only top-level keys are version/refs/records; refs maps env
# names to non-empty string values; the file must be readable only by its
# owner (dsh refuses to read it with group/other bits set) and duplicate keys
# are a parse error — so an existing DEEPSEEK_API_KEY entry is never repeated.

# write_credentials_file KEY — store refs.DEEPSEEK_API_KEY.
# Absent file: written whole (version: 1 + refs + empty records), mode 600.
# Existing file: other content is never destroyed; a clean top-level `refs:`
# line gets the key appended under it (one line), otherwise the file is left
# untouched and manual instructions are printed.
write_credentials_file() {
    local key="${1:-}"
    local file="${CREDENTIALS_FILE:-${DSH_HOME:-$HOME/.dsh}/.credentials.yaml}"
    if [[ -z "$key" ]]; then
        warn "empty API key — nothing stored"
        return 0
    fi
    if [[ "$key" == *$'\n'* || "$key" == *$'\r'* ]]; then
        die "API key contains a line break — refusing to write it"
    fi
    if [[ -e "$file" ]]; then
        append_key_to_credentials "$file" "$key"
    else
        create_credentials_file "$file" "$key"
    fi
}

# create_credentials_file FILE KEY — write a fresh version-1 document, 0600.
create_credentials_file() {
    local file="$1" key="$2"
    local dir quoted tmp
    dir="$(dirname "$file")"
    mkdir -p "$dir"
    quoted="$(yaml_quote "$key")"
    tmp="$dir/.credentials.yaml.tmp.$$"
    (
        umask 077
        {
            printf 'version: 1\n'
            printf 'refs:\n'
            printf '  DEEPSEEK_API_KEY: %s\n' "$quoted"
            printf 'records: {}\n'
        } >"$tmp"
    )
    chmod 600 "$tmp"
    mv -f "$tmp" "$file"
    info "Wrote $file with refs.DEEPSEEK_API_KEY (mode 600)."
}

# append_key_to_credentials FILE KEY — append the key under an existing clean
# top-level `refs:` section, matching the indentation of entries already
# there. Refuses (leaves the file untouched + prints manual instructions)
# when the key already exists or no clean `refs:` line is present.
append_key_to_credentials() {
    local file="$1" key="$2"
    if grep -Eq '^[[:space:]]*DEEPSEEK_API_KEY:' "$file"; then
        info "note: $file already holds a DEEPSEEK_API_KEY entry — left unchanged."
        info "      To change the key, edit refs.DEEPSEEK_API_KEY in $file manually."
        return 0
    fi
    # Only `refs:` with nothing after the colon (no inline map, no comment)
    # is a shape this text-level append can keep valid.
    local refs_hit
    refs_hit="$(grep -nE '^refs:[[:space:]]*$' "$file" | head -n 1 || true)"
    if [[ -z "$refs_hit" ]]; then
        warn "$file exists without a clean top-level refs: line — not rewriting it."
        manual_credentials_hint "$file"
        return 0
    fi
    local line_no indent quoted tmp
    line_no="${refs_hit%%:*}"
    # Match the indentation of refs entries already in the file (default: 2).
    indent="$(awk -v n="$line_no" '
        NR <= n { next }
        /^[[:space:]]*$/ || /^[[:space:]]*#/ { next }
        /^[[:space:]]+/ { match($0, /^[[:space:]]+/); print substr($0, 1, RLENGTH); exit }
        { exit }
    ' "$file")"
    indent="${indent:-  }"
    quoted="$(yaml_quote "$key")"
    tmp="${file}.tmp.$$"
    (
        umask 077
        # The key line travels via the environment, NOT through awk -v: awk
        # applies C-escape processing to -v values (\\ -> \, \" -> "), which
        # would corrupt the already-YAML-escaped key the moment it contains a
        # literal backslash or quote. ENVIRON carries the bytes verbatim.
        LINE="${indent}DEEPSEEK_API_KEY: ${quoted}" awk -v n="$line_no" \
            'NR == n { print; print ENVIRON["LINE"]; next } { print }' "$file" >"$tmp"
    )
    chmod 600 "$tmp"
    mv -f "$tmp" "$file"
    info "Appended refs.DEEPSEEK_API_KEY to $file (mode 600)."
}

# manual_credentials_hint FILE — exact format for a hand edit (stderr).
manual_credentials_hint() {
    local file="$1"
    cat >&2 <<EOF
Add the key manually to the refs section of $file
(leave every other section intact):

  version: 1
  refs:
    DEEPSEEK_API_KEY: <your-key>

Then make the file readable only by you:

  chmod 600 $file
EOF
}

# --- engine version pin (scripts/engine-version.txt) --------------------------
#
# The pinned @deepseek-ai/dsh version lives in exactly one place:
# scripts/engine-version.txt. install.sh, CI and the runbooks all read it from
# there, so a bump cannot leave one of them behind — the drift that once kept a
# server silently running an old engine while the repo and CI already demanded
# the new one (see docs/superpowers/plans/2026-09-11-dsh-engine-upgrade.md).

# read_engine_version — print the pinned version. Looks next to this script
# first, then in the repo checkout (the piped-install case, where the script
# itself has no directory on disk and the pin arrives with the clone).
# A candidate that is present but unusable is reported with its own reason
# (missing / not a regular file / unreadable / empty) and the search continues,
# so an empty file next to the script still falls back to the repo checkout.
# If no candidate yields a version the function warns once more and returns
# non-zero; it never dies — the installer keeps going, it just cannot pin.
read_engine_version() {
    local file ver
    local reasons=()
    local candidates=()
    if [[ -n "${ENGINE_VERSION_FILE:-}" ]]; then
        candidates+=("$ENGINE_VERSION_FILE")
    fi
    candidates+=("$REPO_DIR/scripts/engine-version.txt")
    for file in "${candidates[@]}"; do
        if [[ ! -e "$file" ]]; then
            reasons+=("missing: $file")
            continue
        fi
        if [[ ! -f "$file" ]]; then
            warn "engine version file $file is not a regular file — skipping it."
            reasons+=("not-a-file: $file")
            continue
        fi
        if [[ ! -r "$file" ]]; then
            warn "engine version file $file exists but is not readable — skipping it."
            reasons+=("unreadable: $file")
            continue
        fi
        ver="$(head -n 1 "$file" | tr -d '[:space:]')" || true
        if [[ -z "$ver" ]]; then
            warn "engine version file $file is empty — skipping it."
            reasons+=("empty: $file")
            continue
        fi
        printf '%s' "$ver"
        return 0
    done
    warn "cannot determine the pinned @deepseek-ai/dsh version: ${reasons[*]}"
    warn "restore scripts/engine-version.txt (one version line) in the repository and re-run."
    return 1
}

# dsh_version_tokens — every semver-like token `dsh --version` prints, one per
# line, de-duplicated in output order. The command may print a banner such as
# "node v22.11.0 dsh/0.1.5-rc.1", so parsing a single first-line token would
# report a false mismatch when the engine version is not the first token.
dsh_version_tokens() {
    dsh --version 2>/dev/null \
        | grep -oE '[0-9]+\.[0-9]+\.[0-9]+([-+.][0-9A-Za-z.-]+)?' \
        | awk '!seen[$0]++' || true
}

# refresh_engine_mirror — drop the physical @deepseek-ai mirror a previous
# engine version left in $DSH_HOME/profiles/node_modules. link-core and older
# boot paths could otherwise keep resolving the stale packages after the engine
# was updated and compile the workspace against old types. dsh owns its module
# resolution; link-core re-links the workspace from the fresh global install.
refresh_engine_mirror() {
    local mirror="$DSH_HOME/profiles/node_modules/@deepseek-ai"
    if [[ -e "$mirror" ]]; then
        info "Refreshing the engine mirror at $mirror (removing the previous version's copy)..."
        rm -rf "$mirror"
    fi
}

# --- environment steps (idempotent) ------------------------------------------

# node_ready — npm present AND a node that satisfies the pinned dsh engine's
# `^24.22.3 || >=26.13.1` (25.x is not accepted). npm ships with the NodeSource
# install, while a bare apt nodejs often lacks it — and npm is what installs
# dsh and pnpm here.
node_ready() {
    command -v node >/dev/null 2>&1 || return 1
    command -v npm >/dev/null 2>&1 || return 1
    local v major minor patch
    v="$(node --version 2>/dev/null || true)"
    v="${v#v}"
    IFS=. read -r major minor patch <<< "${v%%-*}"
    [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
    patch="${patch%%[^0-9]*}"
    patch="${patch:-0}"
    if (( major == 24 )); then
        (( minor > 22 || (minor == 22 && patch >= 3) ))
    elif (( major == 26 )); then
        (( minor > 13 || (minor == 13 && patch >= 1) ))
    else
        (( major >= 27 ))
    fi
}

install_node_24() {
    info "Installing Node.js ${NODE_MAJOR_MIN}.x via NodeSource (dsh requires Node.js ^24.22.3 or >=26.13.1)..."
    if ! command -v curl >/dev/null 2>&1; then
        apt_install curl
    fi
    curl -fsSL "$NODESOURCE_SETUP_URL" | run_pipe bash -
    run_priv apt-get install -y nodejs
    hash -r
    node_ready || die "Node.js 24.22.3+ (or 26.13.1+) still unavailable after the NodeSource install"
    info "node $(node --version) ready"
}

ensure_tooling() {
    if node_ready; then
        info "node $(node --version) ready"
    else
        install_node_24
    fi
    if command -v pnpm >/dev/null 2>&1; then
        info "pnpm $(pnpm --version 2>/dev/null || true) ready"
    else
        info "Installing pnpm globally (npm i -g pnpm)..."
        run_priv npm install -g pnpm
        hash -r
        command -v pnpm >/dev/null 2>&1 || die "pnpm not found after the global install"
        info "pnpm installed"
    fi
    if command -v git >/dev/null 2>&1; then
        info "git $(git --version 2>/dev/null || true) ready"
    else
        info "Installing git via apt..."
        apt_install git
    fi
}

ensure_dsh() {
    local expected tokens count
    expected="$(read_engine_version || true)"
    if command -v dsh >/dev/null 2>&1; then
        tokens="$(dsh_version_tokens)"
        count=0
        if [[ -n "$tokens" ]]; then
            count="$(printf '%s\n' "$tokens" | wc -l | tr -d '[:space:]')"
        fi
        if [[ -z "$expected" ]]; then
            info "dsh already installed (pinned version unknown — see the warning above)"
        elif printf '%s\n' "$tokens" | grep -qxF "$expected"; then
            # The expected version is one of the tokens (it need not be the
            # first: `dsh --version` may print a banner with other versions).
            info "dsh already installed ($expected — matches scripts/engine-version.txt)"
        else
            # One-command update: re-running this installer upgrades the engine
            # too. sudo is only spent on a mismatch, never on a matching run.
            if [[ "$count" -eq 0 ]]; then
                warn "could not determine the installed dsh version — dsh --version printed nothing version-like."
            else
                info "dsh version mismatch (installed: $(printf '%s' "$tokens" | tr '\n' ' ')) — updating to the pinned $expected ..."
            fi
            run_priv npm install -g "@deepseek-ai/dsh@$expected"
            hash -r
            refresh_engine_mirror
            tokens="$(dsh_version_tokens)"
            if printf '%s\n' "$tokens" | grep -qxF "$expected"; then
                info "dsh updated to $expected"
            else
                warn "dsh still does not report $expected after the update (dsh --version: $(printf '%s' "$tokens" | tr '\n' ' '))."
                warn "the workspace build may fail — install the pinned engine manually and re-run."
            fi
        fi
        return 0
    fi
    if [[ -z "$expected" ]]; then
        # Refuse to install unpinned (latest): that is exactly what silently
        # drifted the engine under the server before. ensure_repo has run by
        # now, so this only happens if the pin file is missing/empty in the repo.
        die "cannot install dsh: scripts/engine-version.txt is missing or empty, and installing unpinned is what silently drifted this server before"
    fi
    # Pin the CLI: an unpinned `latest` has silently drifted the whole engine
    # under the server before (see docs/superpowers/plans/2026-09-11-dsh-engine-upgrade.md).
    # The version itself now lives in exactly one file: scripts/engine-version.txt.
    info "Installing @deepseek-ai/dsh@$expected globally (npm i -g @deepseek-ai/dsh@$expected)..."
    run_priv npm install -g "@deepseek-ai/dsh@$expected"
    hash -r
    # npm's global bin dir may not be on this shell's PATH; locate dsh there.
    if ! command -v dsh >/dev/null 2>&1; then
        local npm_bin
        npm_bin="$(npm prefix -g 2>/dev/null || true)/bin"
        if [[ -n "$npm_bin" && -x "$npm_bin/dsh" ]]; then
            PATH="$npm_bin:$PATH"
            export PATH
        fi
    fi
    command -v dsh >/dev/null 2>&1 || die "dsh not found after the global install (check PATH)"
    info "dsh installed ($(command -v dsh))"
}

ensure_repo() {
    if [[ -d "$REPO_DIR/.git" || -f "$REPO_DIR/.git" ]]; then
        info "Updating repo at $REPO_DIR (git pull --ff-only)..."
        git -C "$REPO_DIR" pull --ff-only
    elif [[ -e "$REPO_DIR" ]]; then
        die "$REPO_DIR exists but is not a git checkout — move it away or set DSH_BALBES_REPO_DIR"
    else
        info "Cloning $REPO_URL into $REPO_DIR..."
        git clone "$REPO_URL" "$REPO_DIR"
    fi
}

# extract_profile_settings — print the top-level "- id:" sequence entries of a
# profile patch. dsh 0.1.7 persists admin-managed settings (model connections,
# Telegram, default model, ...) as such entries appended to the profile patch;
# the repository composition is the single "- insert:" item, so every top-level
# entry carrying an id is a settings override.
extract_profile_settings() {
    awk '
        /^- id:/ { keep = 1 }
        /^- / && $0 !~ /^- id:/ { keep = 0 }
        /^[^[:space:]-]/ { keep = 0 }
        keep { print }
    ' "$1"
}

# sync_profile — repository profile is the source of truth: the installed copy
# is replaced wholesale (rm + cp) so a stale local copy cannot survive. The one
# exception is the profile patch's SETTINGS OVERRIDES: dsh 0.1.7 stores them as
# top-level "- id:" entries inside cordis.patch.yml, so a wholesale copy would
# wipe every admin-managed setting on each update. Extract them first and
# re-append them to the freshly copied patch.
sync_profile() {
    local src="$REPO_DIR/profiles/$PROFILE_NAME"
    local profiles_dir dst preserved=""
    if [[ ! -f "$src/package.json" ]]; then
        die "profile '$PROFILE_NAME' not found at $src (is the repo up to date?)"
    fi
    mkdir -p "$DSH_HOME/profiles"
    profiles_dir="$(cd "$DSH_HOME/profiles" && pwd -P)"
    if [[ "$profiles_dir" == "/" ]]; then
        die "refusing to operate on '$profiles_dir' (DSH_HOME resolves to filesystem root)"
    fi
    dst="$profiles_dir/$PROFILE_NAME"
    if [[ -f "$dst/cordis.patch.yml" ]]; then
        preserved="$(extract_profile_settings "$dst/cordis.patch.yml")"
    fi
    info "Syncing profile $src -> $dst ..."
    rm -rf "$dst"
    cp -R "$src" "$dst"
    if [[ -n "$preserved" ]]; then
        printf '\n%s\n' "$preserved" >>"$dst/cordis.patch.yml"
        info "Preserved $(printf '%s\n' "$preserved" | grep -c '^- id:' || true) profile setting entry(ies)."
    fi
    info "Profile synced."
}

# --- key ----------------------------------------------------------------------

# configure_api_key — store the model key ONLY from the environment: there is
# no interactive prompt anymore, because the key is configured in the admin UI
# (section "Модели"). DEEPSEEK_API_KEY stays as the non-interactive pre-seed
# path for automated installs.
configure_api_key() {
    local key="${DEEPSEEK_API_KEY:-}"
    if [[ -z "$key" ]]; then
        info "DEEPSEEK_API_KEY is not set — skipped. Set the model key in the admin UI (section \"Модели\"), or export DEEPSEEK_API_KEY and re-run."
        return 0
    fi
    write_credentials_file "$key"
}

# --- verification + finish ----------------------------------------------------

verify_composition() {
    info "Verifying profile composition: dsh --profile $PROFILE_NAME --dump-config"
    if ! DSH_HOME="$DSH_HOME" dsh --profile "$PROFILE_NAME" --dump-config >/dev/null; then
        die "profile composition check failed — see runbook 'Устранение неполадок'"
    fi
    info "Profile '$PROFILE_NAME' composes OK."
}

# build_workspace — собрать наши пакеты из репо (root pnpm workspace).
# Сборка идёт ДО рестарта сервиса: при падении install.sh выходит с ошибкой,
# работающий сервис не трогается.
build_workspace() {
    info "Building workspace packages (host, workspaces, models, sessions, telegram, memory, memory context, home, contracts, admin SPA)..."
    ( cd "$REPO_DIR" && pnpm install --frozen-lockfile=false && node scripts/link-core.mjs && pnpm -r --if-present run build ) || die "workspace build failed"
    info "Workspace build OK."
}

# copy_host_into_profile — собранный host реальным каталогом в node_modules
# профиля (резолв @deepseek-ai подъёмом к зеркалу $DSH_HOME/profiles/node_modules).
copy_host_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local dst="$profile_dir/node_modules/dsh-balbes-host"
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$REPO_DIR/packages/bundles/dsh-balbes-host" "$dst"
    rm -f "$dst/tsconfig.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Host bundle copied into $dst"
}

# copy_workspaces_into_profile — собранный плагин воркспейсов реальным
# каталогом в node_modules профиля (тот же рецепт, что и host).
copy_workspaces_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-workspaces"
    local dst="$profile_dir/node_modules/dsh-balbes-workspaces"
    if [[ ! -d "$src/lib" ]]; then
        die "workspaces plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Workspaces plugin copied into $dst"
}

# copy_git_into_profile — зеркало copy_workspaces_into_profile: собранный
# git-плагин копируется реальным каталогом в node_modules профиля.
copy_git_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-git"
    local dst="$profile_dir/node_modules/dsh-balbes-git"
    if [[ ! -d "$src/lib" ]]; then
        die "git plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Git plugin copied into $dst"
}

# copy_models_into_profile — зеркало copy_workspaces_into_profile: собранный
# плагин моделей копируется реальным каталогом в node_modules профиля.
copy_models_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-models"
    local dst="$profile_dir/node_modules/dsh-balbes-models"
    if [[ ! -d "$src/lib" ]]; then
        die "models plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Models plugin copied into $dst"
}

# copy_telegram_into_profile — зеркало copy_models_into_profile: собранный
# плагин telegram копируется реальным каталогом в node_modules профиля.
copy_telegram_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-telegram"
    local dst="$profile_dir/node_modules/dsh-balbes-telegram"
    if [[ ! -d "$src/lib" ]]; then
        die "telegram plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Telegram plugin copied into $dst"
}

# copy_sessions_into_profile — зеркало copy_telegram_into_profile: собранный
# плагин сессий воркспейса копируется реальным каталогом в node_modules профиля.
copy_sessions_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-sessions"
    local dst="$profile_dir/node_modules/dsh-balbes-sessions"
    if [[ ! -d "$src/lib" ]]; then
        die "sessions plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Sessions plugin copied into $dst"
}

# copy_home_into_profile — зеркало copy_sessions_into_profile: собранный
# плагин глобального home-контекста копируется реальным каталогом в
# node_modules профиля.
copy_home_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-home"
    local dst="$profile_dir/node_modules/dsh-balbes-home"
    if [[ ! -d "$src/lib" ]]; then
        die "home plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Home plugin copied into $dst"
}

# copy_memory_into_profile — зеркало copy_home_into_profile: собранный
# плагин памяти копируется реальным каталогом в node_modules профиля.
copy_memory_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-memory"
    local dst="$profile_dir/node_modules/dsh-balbes-memory"
    if [[ ! -d "$src/lib" ]]; then
        die "memory plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Memory plugin copied into $dst"
}

# copy_memory_context_into_profile — зеркало copy_memory_into_profile: собранный
# плагин доставки памяти копируется в node_modules профиля.
copy_memory_context_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-memory-context"
    local dst="$profile_dir/node_modules/dsh-balbes-memory-context"
    if [[ ! -d "$src/lib" ]]; then
        die "memory context plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Memory context plugin copied into $dst"
}

# copy_memory_admin_into_profile — зеркало copy_memory_into_profile: собранный
# плагин админ-поверхности памяти копируется в node_modules профиля.
copy_memory_admin_into_profile() {
    local profile_dir="$DSH_HOME/profiles/$PROFILE_NAME"
    local src="$REPO_DIR/packages/plugins/dsh-balbes-memory-admin"
    local dst="$profile_dir/node_modules/dsh-balbes-memory-admin"
    if [[ ! -d "$src/lib" ]]; then
        die "memory admin plugin not built at $src/lib — build step failed"
    fi
    mkdir -p "$profile_dir/node_modules"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    rm -f "$dst/tsconfig.json" "$dst/tsconfig.build.json"
    rm -rf "$dst/tests" "$dst/src" "$dst/lib/types"
    chmod -R u+rwX,go-w "$dst"
    info "Memory admin plugin copied into $dst"
}

# deploy_ui — собрать dist SPA в $DSH_HOME/balbes/ui (без старых файлов).
deploy_ui() {
    local src="$REPO_DIR/packages/frontend/dsh-balbes-admin/dist"
    local dst="$UI_DIR"
    if [[ ! -f "$src/index.html" ]]; then
        die "SPA dist missing at $src — workspace build did not produce it"
    fi
    mkdir -p "$(dirname "$dst")"
    rm -rf "$dst"
    cp -R "$src" "$dst"
    info "Admin UI deployed to $dst"
}

# admin_credentials_ensure — создать admin-auth.json один раз (600) и
# напечатать логин/пароль. Повторный запуск = печать логина + подсказка.
admin_credentials_ensure() {
    local core_module="$DSH_HOME/profiles/$PROFILE_NAME/node_modules/dsh-balbes-host/lib/core.js"
    [[ -f "$core_module" ]] || die "host core not built at $core_module — build step failed"
    local out login created password
    out="$(DSH_HOME="$DSH_HOME" node "$REPO_DIR/scripts/admin-creds.mjs" ensure --core "$core_module" --home "$DSH_HOME")" || die "admin credentials step failed"
    login="$(printf '%s' "$out" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).login")"
    created="$(printf '%s' "$out" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).created")"
    if [[ "$created" == "true" ]]; then
        password="$(printf '%s' "$out" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).password")"
        chmod 600 "$ADMIN_AUTH_FILE"
        info "Admin credentials generated (stored hashed, printed once):"
        info "  login:    $login"
        info "  password: $password"
    else
        info "Admin login (unchanged): $login"
        info "Admin password is stored hashed only; reset it with: bash scripts/install.sh --reset-admin-password"
    fi
}

# admin_password_reset — новый пароль и ротация jwtSecret (старые JWT сразу
# недействительны); логин не меняется.
admin_password_reset() {
    local core_module="$DSH_HOME/profiles/$PROFILE_NAME/node_modules/dsh-balbes-host/lib/core.js"
    [[ -f "$ADMIN_AUTH_FILE" ]] || die "no admin auth file at $ADMIN_AUTH_FILE"
    [[ -f "$core_module" ]] || die "host core not built at $core_module — run the installer once first"
    local out login password
    out="$(DSH_HOME="$DSH_HOME" node "$REPO_DIR/scripts/admin-creds.mjs" reset --core "$core_module" --home "$DSH_HOME")" || die "password reset failed"
    login="$(printf '%s' "$out" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).login")"
    password="$(printf '%s' "$out" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).password")"
    info "Password reset for login: $login"
    info "  new password (printed once): $password"
}

# write_systemd_unit — шаблон юнита (спека 9.5.8); пути владельца подставляются.
write_systemd_unit() {
    local unit="/etc/systemd/system/$SERVICE_NAME.service"
    local dsh_bin home
    dsh_bin="$(command -v dsh)" || die "dsh not found"
    home="$HOME"
    run_priv tee "$unit" >/dev/null <<EOF
[Unit]
Description=dsh-balbes server (agent host + admin API)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$home
Environment=DSH_HOME=$DSH_HOME
Environment=BALBES_PORT=$BALBES_PORT
Environment=BALBES_UI_DIST=$UI_DIR
ExecStart=$dsh_bin --profile $PROFILE_NAME
Restart=on-failure
RestartSec=3
TimeoutStopSec=20
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$DSH_HOME $home
RestrictSUIDSGID=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true

[Install]
WantedBy=multi-user.target
EOF
    run_priv systemctl daemon-reload
    run_priv systemctl enable "$SERVICE_NAME.service"
    run_priv systemctl restart "$SERVICE_NAME.service"
    info "systemd unit $SERVICE_NAME enabled and started."
}

# health_check — сервис отвечает POST /api/health (R-API-1: всё POST).
# После пересинка профиля первый холодный старт dsh может занимать заметно
# дольше тёплого (первичная инициализация хранилищ, загрузка ядра), поэтому
# проверка ретраится с паузой до HEALTH_RETRIES * HEALTH_RETRY_SLEEP = 120 c.
health_check() {
    local attempt=0 ok
    while true; do
        attempt=$((attempt + 1))
        ok="$(curl -fsS -X POST "http://127.0.0.1:$BALBES_PORT/api/health" 2>/dev/null || true)"
        if [[ "$ok" == *'"ok":true'* ]]; then
            info "Health OK: POST http://127.0.0.1:$BALBES_PORT/api/health"
            return 0
        fi
        if (( attempt >= ${HEALTH_RETRIES:-40} )); then
            break
        fi
        info "Health not ready yet (attempt $attempt/${HEALTH_RETRIES:-40}) — waiting ${HEALTH_RETRY_SLEEP:-3}s..."
        sleep "${HEALTH_RETRY_SLEEP:-3}"
    done
    warn "health check failed after ${HEALTH_RETRIES:-40} attempts — see: systemctl status $SERVICE_NAME; journalctl -u $SERVICE_NAME -n 50"
    return 1
}

print_admin_summary() {
    local ip
    ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    ip="${ip:-<IP>}"
    cat <<EOF

=====================================================================
Installation complete. Admin UI: http://$ip:$BALBES_PORT

  Login:    (printed above / see the install log)
  Password: (printed once on first install; reset via:
             bash scripts/install.sh --reset-admin-password)
  Model key: set it in the admin UI, section "Модели" (or export
             DEEPSEEK_API_KEY and re-run the installer).

Smoke without a browser (JWT):
  TOKEN=\$(curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/auth/login \\
    -H 'content-type: application/json' \\
    -d '{"login":"<LOGIN>","password":"<PASSWORD>"}' | \\
    node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).token")
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/prompt \\
    -H "authorization: Bearer \$TOKEN" \\
    -d '{"prompt":"Напиши ok"}'
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/workspaces/list \\
    -H "authorization: Bearer \$TOKEN"
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/workspaces/create \\
    -H "authorization: Bearer \$TOKEN" -H 'content-type: application/json' \\
    -d '{"name":"my-project"}'
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/workspaces/delete \\
    -H "authorization: Bearer \$TOKEN" -H 'content-type: application/json' \\
    -d '{"name":"my-project"}'
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/models/list \\
    -H "authorization: Bearer \$TOKEN"
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/sessions/list \\
    -H "authorization: Bearer \$TOKEN" -H 'content-type: application/json' \\
    -d '{"scope":"home"}'
  curl -fsS -X POST http://127.0.0.1:$BALBES_PORT/api/telegram/status \\
    -H "authorization: Bearer \$TOKEN"
=====================================================================
EOF
}

main() {
    info "== dsh '$PROFILE_NAME' installer (Stage 2: server + admin) =="
    info "repo: $REPO_URL -> $REPO_DIR"
    info "dsh home: $DSH_HOME"
    if [[ "$(id -u)" -eq 0 ]]; then
        warn "running as root: privileged steps skip sudo"
    fi
    ensure_tooling
    # Repo checkout first: it carries scripts/engine-version.txt, the single
    # source of the pinned engine version, which ensure_dsh reads (a piped
    # `curl ... | bash` has no script directory on disk).
    ensure_repo
    ensure_dsh
    if [[ "$RESET_ADMIN_PASSWORD" -eq 1 ]]; then
        admin_password_reset
        health_check || true
        exit 0
    fi
    build_workspace
    sync_profile
    copy_host_into_profile
    copy_workspaces_into_profile
    copy_git_into_profile
    copy_models_into_profile
    copy_telegram_into_profile
    copy_sessions_into_profile
    copy_home_into_profile
    copy_memory_into_profile
    copy_memory_context_into_profile
    copy_memory_admin_into_profile
    deploy_ui
    configure_api_key
    verify_composition
    admin_credentials_ensure
    write_systemd_unit
    health_check || die "service did not pass health check"
    print_admin_summary
}

# Run main when executed directly — as a file (`bash install.sh`) or via
# stdin (`curl ... | bash`, where BASH_SOURCE[0] is unset) — but not when
# sourced (tests load functions with `source install.sh`).
if [[ "${BASH_SOURCE[0]:-}" == "$0" || -z "${BASH_SOURCE[0]:-}" ]]; then
    main "$@"
fi
