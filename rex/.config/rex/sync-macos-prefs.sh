#!/usr/bin/env bash
set -euo pipefail

# Sync portable Rex macOS preferences between UserDefaults (com.superlogical.rex)
# and client-prefs.json / server-prefs.json in this dotfiles directory.
#
# New machine setup:
#   cd ~/dotfiles && stow rex
#   rex config check && rex config reload
#   ~/.config/rex/sync-macos-prefs.sh apply --dry-run
#   ~/.config/rex/sync-macos-prefs.sh apply
#   # Then restart Rex for all UserDefaults changes to take effect.
#
# Save changes made in Rex Settings (refreshes only keys already in the JSON files):
#   ~/.config/rex/sync-macos-prefs.sh export
#
# Scope to just client or server:
#   ~/.config/rex/sync-macos-prefs.sh apply client
#   ~/.config/rex/sync-macos-prefs.sh export server

# Resolve symlinks so export writes directly into the dotfiles repo.
resolve_dir() {
  local src="$1" dir
  while [[ -L "$src" ]]; do
    dir="$(cd -P "$(dirname "$src")" && pwd)"
    src="$(readlink "$src")"
    [[ "$src" != /* ]] && src="$dir/$src"
  done
  cd -P "$(dirname "$src")" && pwd
}

CONFIG_DIR="$(resolve_dir "$0")"
DOMAIN="com.superlogical.rex"
PLIST_PATH="$HOME/Library/Preferences/${DOMAIN}.plist"
CLIENT_PREFS_FILE="$CONFIG_DIR/client-prefs.json"
SERVER_PREFS_FILE="$CONFIG_DIR/server-prefs.json"

usage() {
  cat <<EOF
Usage: $(basename "$0") <export|apply> [client|server|all] [--dry-run]

Sync portable Rex macOS preferences between UserDefaults ($DOMAIN)
and this dotfiles directory ($CONFIG_DIR).

Commands:
  export [client|server|all]             Refresh tracked keys in JSON from UserDefaults
  apply  [client|server|all] [--dry-run] Apply JSON preferences to UserDefaults
EOF
}

cmd="${1:-}"
shift || true

scope="all"
dry_run="0"

for arg in "$@"; do
  case "$arg" in
    client|server|all) scope="$arg" ;;
    --dry-run) dry_run="1" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage; exit 1 ;;
  esac
done

run() {
  if [[ "$dry_run" == "1" ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

export_file() {
  local file="$1" label="$2"
  [[ -f "$file" ]] || return 0

  local tmp count=0
  tmp="$(mktemp)"
  printf '{}\n' > "$tmp"

  while IFS= read -r key; do
    local type_out val escaped_key json_val
    type_out="$(defaults read-type "$DOMAIN" "$key" 2>/dev/null)" || continue
    case "$type_out" in
      "Type is boolean")
        val="$(defaults read "$DOMAIN" "$key")"
        if [[ "$val" == "1" ]]; then json_val="true"; else json_val="false"; fi
        ;;
      "Type is integer"|"Type is float")
        json_val="$(defaults read "$DOMAIN" "$key")"
        ;;
      "Type is string")
        val="$(defaults read "$DOMAIN" "$key")"
        json_val="$(jq -Rn --arg v "$val" '$v')"
        ;;
      "Type is array")
        escaped_key="${key//./\\.}"
        json_val="$(plutil -extract "$escaped_key" json -o - "$PLIST_PATH")"
        ;;
      *)
        echo "Skipping unsupported type for $key ($type_out)" >&2
        continue
        ;;
    esac

    jq --arg k "$key" --argjson v "$json_val" '.[$k] = $v' "$tmp" > "${tmp}.next"
    mv "${tmp}.next" "$tmp"
    count=$((count + 1))
  done < <(jq -r 'keys[]' "$file")

  jq -S '.' "$tmp" > "$file"
  rm -f "$tmp"
  echo "Exported $count $label preferences to $file"
}

apply_file() {
  local file="$1" label="$2"
  [[ -f "$file" ]] || return 0

  local count=0
  while IFS=$'\t' read -r key type val; do
    case "$type" in
      boolean)
        run defaults write "$DOMAIN" "$key" -bool "$val"
        ;;
      number)
        if [[ "$val" == *.* ]]; then
          run defaults write "$DOMAIN" "$key" -float "$val"
        else
          run defaults write "$DOMAIN" "$key" -int "$val"
        fi
        ;;
      string)
        run defaults write "$DOMAIN" "$key" -string "$val"
        ;;
      array)
        local arr=()
        while IFS= read -r item; do
          arr+=("$item")
        done < <(jq -r --arg k "$key" '.[$k][]' "$file")
        run defaults write "$DOMAIN" "$key" -array "${arr[@]}"
        ;;
      *)
        echo "Skipping unsupported value type for $key ($type)" >&2
        continue
        ;;
    esac
    count=$((count + 1))
  done < <(jq -r 'to_entries[] | [.key, (.value | type), (if (.value | type) == "array" then "" else (.value | tostring) end)] | @tsv' "$file")

  if [[ "$dry_run" == "1" ]]; then
    echo "Would apply $count $label preferences to $DOMAIN"
  else
    echo "Applied $count $label preferences to $DOMAIN"
  fi
}

case "$cmd" in
  export)
    [[ "$scope" == "client" || "$scope" == "all" ]] && export_file "$CLIENT_PREFS_FILE" "client"
    [[ "$scope" == "server" || "$scope" == "all" ]] && export_file "$SERVER_PREFS_FILE" "server"
    ;;
  apply)
    [[ "$scope" == "client" || "$scope" == "all" ]] && apply_file "$CLIENT_PREFS_FILE" "client"
    [[ "$scope" == "server" || "$scope" == "all" ]] && apply_file "$SERVER_PREFS_FILE" "server"
    if [[ "$dry_run" != "1" ]]; then
      echo "Restart Rex for all UserDefaults changes to take effect."
    fi
    ;;
  *)
    usage
    exit 1
    ;;
esac
