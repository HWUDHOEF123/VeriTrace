#!/usr/bin/env bash
# Prepare the backend in the current git worktree (main or linked). Idempotent.
#   - creates backend/venv, syncs the runtime lock and installs development tools
#   - linked worktrees: writes backend/.env.local with free ports and lower concurrency;
#     --new-worktree adds a unique namespace for a worktree that has never been used
#     secrets are read from the main worktree's backend/.env (see app/config.py)
#   - runs the environment self-check
# Usage: backend/scripts/bootstrap_worktree.sh [--new-worktree]
set -euo pipefail
cd "$(dirname "$0")/.."

new_worktree=false
if [ "$#" -eq 1 ] && [ "$1" = "--new-worktree" ]; then
  new_worktree=true
elif [ "$#" -ne 0 ]; then
  echo "Usage: $0 [--new-worktree]" >&2
  exit 2
fi

uv venv venv --python 3.11 --allow-existing -q
VIRTUAL_ENV=venv uv pip sync requirements.txt -q
uv pip install --python venv/bin/python -r requirements-dev.in -c requirements.txt -q

if [ -f ../.git ] && [ ! -e .env.local ]; then
  (
    lock_dir="/tmp/veritrace-worktree-ports-$(id -u).lock"
    env_tmp=""
    for ((attempt = 1; ; attempt++)); do
      if mkdir "$lock_dir" 2>/dev/null; then
        break
      fi
      if ((attempt == 30)); then
        echo "Could not acquire worktree port lock: $lock_dir" >&2
        exit 1
      fi
      sleep 1
    done
    trap 'if [ -n "$env_tmp" ]; then rm -f "$env_tmp"; fi; rmdir "$lock_dir"' EXIT
    trap 'exit 1' HUP INT TERM
    if [[ -e .env.local || -L .env.local ]]; then
      exit 0
    fi

    namespace=""
    if [ "$new_worktree" = true ]; then
      namespace=$(venv/bin/python -c '
from dotenv import dotenv_values
from app.config import new_worktree_namespace

local_env = {key.lower(): value for key, value in dotenv_values(".env").items()}
if not local_env.get("case_namespace"):
    print(new_worktree_namespace())
')
    fi
    if [ -z "$namespace" ]; then
      # Validate the existing namespace before writing a first local override file.
      venv/bin/python -c 'from app.config import get_settings; get_settings()'
    fi
    if ! command -v lsof >/dev/null 2>&1; then
      echo "lsof is required to check worktree ports" >&2
      exit 1
    fi
    used=" 8000 5173 "  # offset 0 is reserved for the main worktree
    worktrees=$(git worktree list --porcelain)
    while IFS= read -r line; do
      [[ $line == "worktree "* ]] || continue
      f="${line#worktree }/backend/.env.local"
      if [ -f "$f" ]; then
        used+="$(awk -F= '/^(API|FRONTEND)_PORT=[0-9]/ {printf "%d ", $2}' "$f")"
      fi
    done <<< "$worktrees"
    for ((off = 1; off <= 99; off++)); do
      api=$((8000 + off))
      fe=$((5173 + off))
      [[ $used == *" $api "* || $used == *" $fe "* ]] && continue
      lsof -nP -iTCP:"$api" -sTCP:LISTEN >/dev/null 2>&1 && continue
      lsof -nP -iTCP:"$fe" -sTCP:LISTEN >/dev/null 2>&1 && continue
      break
    done
    if ((off > 99)); then
      echo "No free worktree port pair (API 8001–8099, frontend 5174–5272)" >&2
      exit 1
    fi

    env_tmp=$(mktemp .env.local.XXXXXX)
    {
      printf '%s\n' '# Per-worktree overrides (git-ignored). Secrets come from the main worktree.'
      printf 'API_PORT=%s\nFRONTEND_PORT=%s\nSEMAPHORE_LIMIT=2\n' "$api" "$fe"
      if [ -n "$namespace" ]; then
        printf 'CASE_NAMESPACE=%s\n' "$namespace"
      fi
    } > "$env_tmp"
    mv "$env_tmp" .env.local
    env_tmp=""
    echo "wrote backend/.env.local (API_PORT=$api FRONTEND_PORT=$fe)"
  )
fi

venv/bin/python scripts/check_env.py
