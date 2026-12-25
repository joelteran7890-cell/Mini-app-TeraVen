#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "No se encontro .env. Ejecuta primero: bash setup-termux.sh"
  exit 1
fi

mkdir -p data/logs data/run

# Sincronizar catalogo si existe en ~/recarven_bot/data/ y es mas reciente y valido
LEGACY_CAT="${HOME}/recarven_bot/data/catalogo_recarven-v4.json"
if [ -f "$LEGACY_CAT" ] && [ ! "$LEGACY_CAT" -ef ./catalogo_recarven-v4.json ]; then
  if [ "$LEGACY_CAT" -nt ./catalogo_recarven-v4.json ]; then
    if node -e "JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'))" "$LEGACY_CAT" >/dev/null 2>&1; then
      cp -f "$LEGACY_CAT" ./catalogo_recarven-v4.json
      echo "+ Catalogo actualizado desde ${LEGACY_CAT}"
    fi
  fi
fi

# Avisar si el bot Python anterior sigue activo con el mismo BOT_TOKEN
if command -v pgrep >/dev/null 2>&1 && pgrep -f 'bot_recarven\.py' >/dev/null 2>&1; then
  echo "AVISO: bot_recarven.py sigue corriendo."
  echo "Si usa el mismo BOT_TOKEN que TeraVen, Telegram dara error 409 Conflict."
  echo "Deten tu sesion tmux anterior con: tmux kill-session -t recarven"
  echo ""
fi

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
