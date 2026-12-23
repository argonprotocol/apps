#!/usr/bin/env bash
set -euo pipefail
umask 077

UNIT=argon-security-updates.service
PREFIX='ARGON_SECURITY_UPDATES '

start_updates() {
  local reason current job_dir script_source report_path launch_error load_state
  if ! reason=$(preflight); then fail "$reason"; fi
  exec 9>/run/lock/argon-security-updates.lock
  flock -x 9
  current=$(systemctl show "$UNIT" --property=SubState --value 2>/dev/null) || {
    load_state=$(systemctl show "$UNIT" --property=LoadState --value 2>/dev/null || true)
    if [[ "$load_state" != not-found ]]; then fail 'Could not read the update service. Retry Report.'; fi
    current=dead
  }
  case "$current" in
    start-pre|start|running|start-post)
      publish_report "$1"
      systemctl show "$UNIT" --property=InvocationID --value | jq -Rc '{invocation:.}'
      return ;;
    exited|dead|failed)
      systemctl stop "$UNIT" >/dev/null 2>&1 || true
      systemctl reset-failed "$UNIT" >/dev/null 2>&1 || true ;;
    *) fail 'Security update service is still transitioning. Retry Report.' ;;
  esac

  job_dir=$(mktemp -d /run/argon-security-updates.XXXXXX)
  script_source=${BASH_EXECUTION_STRING:-}
  if [[ -z "$script_source" ]]; then script_source=$(cat -- "${BASH_SOURCE[0]}"); fi
  if ! printf '%s\n' "$script_source" > "$job_dir/security_updates.sh"; then
    rm -rf -- "$job_dir"
    fail 'Could not prepare the security update script.'
  fi
  # Only filenames and encoded data cross ExecStart. systemd must never expand script contents.
  report_path=$(printf '%s' "$1" | base64 -w0)
  local command=(/bin/bash "$job_dir/security_updates.sh" run "$report_path")
  if systemctl is-active --quiet systemd-logind.service && command -v systemd-inhibit >/dev/null; then
    command=(systemd-inhibit --what=shutdown --mode=block --who=Argon '--why=Installing security updates' -- "${command[@]}")
  fi
  if ! launch_error=$(systemd-run --quiet --unit="$UNIT" --property=Type=exec \
    --property=RemainAfterExit=yes --property=TimeoutStartSec=infinity -- "${command[@]}" 2>&1); then
    # An ambiguous submission may already be running. Keep its source until the worker exits or /run is cleared.
    load_state=$(systemctl show "$UNIT" --property=LoadState --value 2>/dev/null || true)
    if [[ "$load_state" == not-found ]]; then rm -rf -- "$job_dir"; fi
    fail "Could not start security updates. Check systemd and server privileges. ${launch_error:0:240}"
  fi
  publish_report "$1"
  systemctl show "$UNIT" --property=InvocationID --value | jq -Rc '{invocation:.}'
}

run_updates() {
  local before='' after reason='' state=failed checked_at='' changes='[]' report_path worker_dir
  worker_dir=${BASH_SOURCE[0]:-}
  worker_dir=${worker_dir%/*}
  if [[ "$worker_dir" == /run/argon-security-updates.* ]]; then
    # Capture the local path now; the EXIT trap runs after this function returns.
    # shellcheck disable=SC2064
    trap "rm -rf -- $(printf '%q' "$worker_dir")" EXIT
  fi
  report_path=$(printf '%s' "$1" | base64 -d)
  if reason=$(preflight); then
    if before=$(package_versions); then
      emit '{"state":"refreshing","packages":[]}'
      if apt-get -o APT::Update::Error-Mode=any -o Acquire::Retries=0 \
        -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 update; then
        emit '{"state":"installing","packages":[]}'
        if unattended-upgrade; then
          state=completed
          checked_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
        else
          reason='Security updates did not finish. Check the update logs and retry.'
        fi
      else
        reason='Could not refresh security update lists. Check the connection and retry.'
      fi
    else
      reason='Could not read installed package versions. Check the update logs before retrying.'
    fi
  fi
  if [[ -n "$before" ]]; then
    if after=$(package_versions); then
      changes=$(jq -cn --argjson before "$before" --argjson after "$after" '
        (($before + $after) | keys) | map(. as $name | select($before[$name] != $after[$name]) |
          {name:$name,before:$before[$name],after:$after[$name]})')
    else
      state=failed
      checked_at=''
      reason='Could not confirm installed package versions. Check the update logs before retrying.'
    fi
  fi
  emit "$(jq -cn --arg state "$state" --arg checkedAt "$checked_at" --arg error "$reason" --argjson packages "$changes" '
    {$state,$packages} | if $checkedAt != "" then .checkedAt=$checkedAt else . end |
    if $error != "" then .error=$error else . end')"
  [[ "$state" == completed ]]
}

preflight() {
  local command config key value origins=false ID='' VERSION_CODENAME=''
  for command in systemctl systemd-run journalctl apt-get apt-config dpkg-query unattended-upgrade jq flock base64 timeout; do
    if ! command -v "$command" >/dev/null; then
      if [[ "$command" == unattended-upgrade ]]; then
        printf '%s\n' 'Check now is unavailable. Install the unattended-upgrades package on the server first.'
      else
        printf 'Check now is unavailable: required server tool %s is missing.\n' "$command"
      fi
      return 1
    fi
  done
  # /etc/os-release is the trusted OS-provided shell configuration.
  # shellcheck disable=SC1091
  source /etc/os-release
  if [[ "$ID" != ubuntu ]]; then printf '%s\n' 'Check now supports Ubuntu security updates only.'; return 1; fi
  if ! config=$(apt-config --format '%f%N%v%n' dump \
    Unattended-Upgrade::Allowed-Origins Unattended-Upgrade::Origins-Pattern Unattended-Upgrade::Automatic-Reboot 2>/dev/null); then
    printf '%s\n' 'Could not read the server update policy.'; return 1
  fi
  while IFS=$'\t' read -r key value; do
    case "$(printf '%s' "$key" | tr '[:upper:]' '[:lower:]')" in
      unattended-upgrade::allowed-origins|unattended-upgrade::origins-pattern)
        if [[ -n "$value" ]]; then printf '%s\n' 'Could not interpret the server update policy.'; return 1; fi ;;
      unattended-upgrade::allowed-origins::*)
        # APT expands these placeholders later; compare the policy's literal values here.
        # shellcheck disable=SC2016
        case "$value" in
          '${distro_id}:${distro_codename}'|'${distro_id}:${distro_codename}-security'|\
          '${distro_id}ESMApps:${distro_codename}-apps-security'|'${distro_id}ESM:${distro_codename}-infra-security'|\
          "Ubuntu:$VERSION_CODENAME"|"Ubuntu:$VERSION_CODENAME-security"|\
          "UbuntuESMApps:$VERSION_CODENAME-apps-security"|"UbuntuESM:$VERSION_CODENAME-infra-security") origins=true ;;
          *) printf '%s\n' 'The server update policy includes other update sources. Check its allowed origins before retrying.'; return 1 ;;
        esac ;;
      unattended-upgrade::automatic-reboot)
        case "$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')" in
          false|0|no|off|'') ;;
          *) printf '%s\n' 'Disable unattended-upgrades Automatic-Reboot first so the app can respect auction timing.'; return 1 ;;
        esac ;;
      unattended-upgrade::origins-pattern::*)
        printf '%s\n' 'The server update policy includes other update sources. Check its allowed origins before retrying.'; return 1 ;;
      *) printf '%s\n' 'Could not interpret the server update policy.'; return 1 ;;
    esac
  done <<< "$config"
  if [[ "$origins" != true ]]; then printf '%s\n' 'The server update policy has no allowed security origins.'; return 1; fi
}

package_versions() {
  dpkg-query -W '-f=${binary:Package}\t${Version}\t${db:Status-Status}\n' | jq -Rn '
    [inputs | split("\t") | select(length==3 and .[2]=="installed") | {key:.[0],value:.[1]}] | from_entries'
}

emit() {
  printf '%s%s\n' "$PREFIX" "$(jq -c --arg invocation "${INVOCATION_ID:-}" 'if $invocation!="" then .invocation=$invocation else . end' <<< "$1")"
  timeout 10s journalctl --sync || true
  publish_report "$report_path"
}

publish_report() {
  if [[ -f "$1" ]]; then timeout 40s bash "$1" >/dev/null || true; fi
}

fail() {
  jq -cn --arg error "$1" '{$error}'
  exit 1
}

case "${1:-}" in
  start) start_updates "$2" ;;
  run) run_updates "$2" ;;
  *) fail 'Unknown security update action.' ;;
esac
