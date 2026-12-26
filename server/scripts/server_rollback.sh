#!/usr/bin/env bash
set -euo pipefail
umask 077
shopt -s nullglob

ssh_home="$HOME"
if [[ -n "${SUDO_USER:-}" && "${SUDO_UID:-0}" != 0 ]]; then
  ssh_home="$(getent passwd "$SUDO_USER" | cut -d: -f6)"
  [[ -n "$ssh_home" ]] || { echo 'Could not resolve the SSH user home directory.' >&2; exit 1; }
fi

action="${1:-}"
if [[ "$action" == prepare ]]; then
  server_root="$(cd "$(dirname "$0")/../.." && pwd -P)"
elif [[ "$action" == restore ]]; then
  snapshot="$(cd "${2:?Usage: server_rollback.sh restore <snapshot-directory>}" && pwd -P)"
  server_root="$(cat "$snapshot/server-root")"
else
  echo 'Usage: server_rollback.sh prepare | restore <snapshot-directory>' >&2
  exit 1
fi

server_dir="$server_root/server"
data_dir="$server_root/data/argon"
backup_dir="$server_root/backups"
[[ -d "$data_dir" ]]
mkdir -p "$backup_dir"

exec 8>"$backup_dir/.rollback.lock"
flock -n 8 || { echo 'Another rollback operation is running.' >&2; exit 1; }
if [[ -s /tmp/installer.lock ]]; then
  installer_pid="$(cat /tmp/installer.lock)"
  if [[ "$installer_pid" =~ ^[0-9]+$ ]] && kill -0 "$installer_pid" 2>/dev/null; then
    echo 'Stop or wait for the running installer before preparing or restoring a rollback.' >&2
    exit 1
  fi
fi

status_unit="argon-server-status-$(printf '%s' "$server_dir/scripts/installer.sh" | cksum | awk '{print $1}')"

validate_data() {
  local data="$1"
  jq -e -s 'length == 1' "$data/bot-state.json" >/dev/null
  if [[ "$(sqlite3 -readonly "$data/router.sqlite" 'PRAGMA integrity_check')" != ok ]]; then
    echo 'The saved router database failed its integrity check.' >&2
    return 1
  fi
}

if [[ "$action" == prepare ]]; then
  if [[ -f "$data_dir/bot.sqlite" ]]; then
    echo 'Prepare this rollback before upgrading the JSON-based production backend.' >&2
    exit 1
  fi
  if systemctl cat "$status_unit.timer" >/dev/null 2>&1; then
    echo 'Prepare this rollback before installing server maintenance reporting.' >&2
    exit 1
  fi

  cd "$server_dir"
  project="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)"
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]]
  export COMPOSE_PROJECT_NAME="$project"

  snapshot="$(mktemp -d "$backup_dir/.rollback-XXXXXXXX")"
  trap 'rm -rf "$snapshot"' EXIT
  printf '%s\n' "$server_root" > "$snapshot/server-root"
  docker compose --profile=all ps --status running --services > "$snapshot/running-services"

  echo 'Backing up saved application data with the bot stopped. Unsaved changes are not included.'
  bash scripts/server_backup.sh create --cold | tee "$snapshot/backup.log"
  archive="$(sed -n 's/^Backup ready: //p' "$snapshot/backup.log")"
  [[ -f "$archive" ]]
  tar -xzf "$archive" -C "$snapshot"
  validate_data "$snapshot/data/argon"

  cp -a "$server_dir" "$server_root/config" "$server_root/logs" "$snapshot/"
  for item in gateway account; do
    if [[ -e "$server_root/$item" || -L "$server_root/$item" ]]; then
      cp -a "$server_root/$item" "$snapshot/"
    fi
  done
  if [[ -f "$ssh_home/.argon-server.json" ]]; then
    cp -a "$ssh_home/.argon-server.json" "$snapshot/ssh-install-manifest.json"
  fi

  ready_snapshot="$backup_dir/rollback-${snapshot##*-}"
  mv "$snapshot" "$ready_snapshot"
  trap - EXIT
  printf 'Rollback ready: %s\n' "$ready_snapshot"
  printf 'Restore command: sudo -n bash %q restore %q\n' "$ready_snapshot/server/scripts/server_rollback.sh" "$ready_snapshot"
else
  [[ "$(basename "$snapshot")" == rollback-* ]]
  for item in server config logs running-services; do
    [[ -e "$snapshot/$item" ]]
  done

  # Finish all copying, validation and builds before interrupting the running server.
  staging="$(mktemp -d "$backup_dir/.rollback-restore-XXXXXXXX")"
  trap 'rm -rf "$staging"' EXIT
  cp -a "$snapshot/." "$staging/"
  validate_data "$staging/data/argon"
  cd "$staging/server"
  project="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env)"
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]]
  export COMPOSE_PROJECT_NAME="$project"

  exec 9>"$backup_dir/.backup.lock"
  flock -n 9 || { echo 'Another backup or restore is running.' >&2; exit 1; }
  docker compose --profile=all build bot router nginx gateway-certbot bitcoin-node
  images="$(docker compose --profile=all config --images argon-miner)"
  while IFS= read -r image; do
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      docker image pull "$image"
    fi
  done <<< "$images"

  if systemctl cat "$status_unit.timer" >/dev/null 2>&1; then
    systemctl disable --now "$status_unit.timer"
    systemctl stop "$status_unit.service"
  fi
  docker compose --profile=all stop

  after_test="$(mktemp -d "$backup_dir/after-test-XXXXXXXX")"
  for item in server config logs gateway account; do
    if [[ -e "$server_root/$item" || -L "$server_root/$item" ]]; then
      mv "$server_root/$item" "$after_test/"
    fi
    if [[ -e "$staging/$item" || -L "$staging/$item" ]]; then
      mv "$staging/$item" "$server_root/"
    fi
  done
  if [[ -f "$ssh_home/.argon-server.json" ]]; then
    mv "$ssh_home/.argon-server.json" "$after_test/ssh-install-manifest.json"
  fi
  if [[ -f "$staging/ssh-install-manifest.json" ]]; then
    mv "$staging/ssh-install-manifest.json" "$ssh_home/.argon-server.json"
  fi

  mkdir "$after_test/application-data"
  for path in "$data_dir"/bot-* "$data_dir"/bot.sqlite* "$data_dir"/router "$data_dir"/router.sqlite* \
    "$data_dir"/miningFrames.json "$data_dir"/storage-version.json "$data_dir"/ethereum-gateway-activities.json "$data_dir"/mining-activities.json; do
    if [[ -e "$path" || -L "$path" ]]; then mv "$path" "$after_test/application-data/"; fi
  done
  mv "$staging/data/argon/"* "$data_dir/"

  services=()
  while IFS= read -r service; do services+=("$service"); done < "$snapshot/running-services"
  cd "$server_dir"
  if [[ "${#services[@]}" -gt 0 ]]; then
    docker compose --profile=all up --force-recreate --no-deps --no-build --pull never --wait --wait-timeout 300 "${services[@]}"
  fi
  if grep -qx bot "$snapshot/running-services"; then
    deadline=$((SECONDS + 300))
    until [[ "$(docker compose exec -T bot curl -fsS --max-time 5 http://127.0.0.1:8080/is-ready 2>/dev/null || true)" == true ]]; do
      if (( SECONDS >= deadline )); then
        echo 'The restored bot is not ready. Check docker compose logs bot before retrying.' >&2
        exit 1
      fi
      sleep 5
    done
  fi
  printf 'Production files restored. Test files retained in: %s\n' "$after_test"
fi
