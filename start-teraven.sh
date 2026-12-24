#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "No se encontro .env. Ejecuta primero: bash setup-termux.sh"
  exit 1
fi

mkdir -p data/logs data/run

if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock || true
fi

start_proc() {
  local name="$1"
  local script="$2"
  local pidfile="data/run/${name}.pid"
  local logfile="data/logs/${name}.log"

  if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
    echo "- ${name} ya estaba corriendo (PID $(cat "$pidfile"))"
    return
  fi

  nohup node "$script" >> "$logfile" 2>&1 &
  echo $! > "$pidfile"
  echo "+ ${name} iniciado (PID $(cat "$pidfile")) -> ${logfile}"
}

start_proc "server" "server.js"
start_proc "bot" "termux-polling-bot.js"
start_proc "watcher" "termux-payment-watcher.js"

echo ""
echo "TeraVen activo en http://localhost:3000"
echo "Panel admin: http://localhost:3000/admin"
echo "Ver logs: tail -f data/logs/server.log data/logs/bot.log data/logs/watcher.log"
echo "Detener todo: ./stop-teraven.sh"
