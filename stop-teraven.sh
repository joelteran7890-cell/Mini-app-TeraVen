#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

stop_proc() {
  local name="$1"
  local pidfile="data/run/${name}.pid"
  if [ -f "$pidfile" ]; then
    local pid
    pid=$(cat "$pidfile")
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      echo "- ${name} detenido (PID ${pid})"
    fi
    rm -f "$pidfile"
  else
    echo "- ${name} no estaba activo"
  fi
}

stop_proc "watcher"
stop_proc "bot"
stop_proc "server"

if command -v termux-wake-unlock >/dev/null 2>&1; then
  termux-wake-unlock || true
fi

echo "Todos los servicios de TeraVen fueron detenidos."
