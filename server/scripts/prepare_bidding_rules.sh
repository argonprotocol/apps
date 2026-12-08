#!/usr/bin/env bash
set -eu

config_dir=$1
rules_dir="$config_dir/bidding"
legacy_file="$config_dir/biddingRules.json"
rules_file="$rules_dir/biddingRules.json"
mkdir -p "$rules_dir"

if [ -L "$legacy_file" ]; then
  if [ "$(readlink "$legacy_file")" != "bidding/biddingRules.json" ]; then
    echo "Unexpected bidding rules symlink; refusing to replace it" >&2
    exit 1
  fi
  exit 0
fi

if [ -f "$legacy_file" ]; then
  if [ -e "$rules_file" ]; then
    echo "Both bidding rules locations exist; refusing to overwrite either file" >&2
    exit 1
  fi
  mv "$legacy_file" "$rules_file"
fi
ln -s "bidding/biddingRules.json" "$legacy_file"
