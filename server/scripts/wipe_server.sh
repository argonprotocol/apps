#!/usr/bin/env bash

DIRNAME="$(dirname "$0")"
HOME_DIR="$(realpath "$DIRNAME/../..")"
pkill -f "$HOME_DIR/server/scripts/installer.sh" || true

cd "$HOME_DIR/server" || exit 1

BACKUP_KEEP_BOT_STOPPED=true bash "$HOME_DIR/server/scripts/server_backup.sh" create || exit $?

status_unit="argon-server-status-$(printf '%s' "$HOME_DIR/server/scripts/installer.sh" | cksum | awk '{print $1}')"
unit_path="/etc/systemd/system/$status_unit"
if [[ -f "$unit_path.timer" || -f "$unit_path.service" ]]; then
  if [[ -f "$unit_path.timer" ]]; then systemctl disable --now "$status_unit.timer" || exit 1; fi
  if [[ -f "$unit_path.service" ]]; then systemctl stop "$status_unit.service" || exit 1; fi
  rm -f "$unit_path.timer" "$unit_path.service" && systemctl daemon-reload || exit 1
fi

docker compose --profile=all down --rmi all --volumes

docker system prune -af --volumes

rm -rf "$HOME_DIR"/account
rm -rf "$HOME_DIR"/server*
rm -rf "$HOME_DIR"/config
rm -rf "$HOME_DIR"/gateway
rm -rf "$HOME_DIR"/maintenance-status
rm -rf "$HOME_DIR"/logs
rm -rf "$HOME_DIR"/data

echo "Server wiped clean"
