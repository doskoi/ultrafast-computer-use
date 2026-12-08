#!/bin/zsh

set -eu

if (( $# == 0 )); then
  print -r -- '{"version":"jev-computer-use.response.v1","ok":false,"error":{"code":"usage","message":"Usage: run-agent-desktop.sh --app NAME [--window-id ID] [--session ID] [--agent-id ID] [--surface KIND] [--root REF] [--timeout-ms N] --goal TEXT [--execute] [--max-steps N]"}}'
  exit 64
fi

typeset -A caller_routing
for routing_name in ULTRAFAST_PRIMARY_PROVIDER ULTRAFAST_SECONDARY_PROVIDER ULTRAFAST_FALLBACK_PROVIDER; do
  if (( ${+parameters[$routing_name]} )); then
    caller_routing[$routing_name]="${(P)routing_name}"
  fi
done

jev_env_file="${ULTRAFAST_JEV_ENV_FILE:-${HOME}/.config/ultrafast/jev.env}"
if [[ -r "$jev_env_file" ]]; then
  source "$jev_env_file"
fi

for routing_name in "${(@k)caller_routing}"; do
  export "${routing_name}=${caller_routing[$routing_name]}"
done

script_dir="${0:A:h}"
repo_dir="${script_dir}/../../.."
if [[ ! -f "${repo_dir}/dist/cli.js" ]]; then
  npm --prefix "$repo_dir" run build --silent >&2
fi

node "${repo_dir}/dist/cli.js" run --driver agent-desktop "$@"
