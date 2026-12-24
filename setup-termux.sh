#!/usr/bin/env bash
set -euo pipefail

echo "========================================"
echo "  Configurador gratuito de TeraVen"
echo "  Termux + Termux:API + Telegram"
echo "========================================"
echo ""

# 1. Instalar paquetes en Termux (si aplica)
if command -v pkg >/dev/null 2>&1; then
  echo "[1/5] Actualizando paquetes de Termux..."
  pkg update -y
  pkg install -y nodejs-lts termux-api
else
  echo "[1/5] No se detecto 'pkg' (no parece Termux). Continuando con Node local..."
fi

# 2. Verificar Node 22+ (requerido para node:sqlite nativo)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js no esta instalado."
  exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Se requiere Node.js 22 o superior (tienes $(node -v))."
  exit 1
fi
echo "[2/5] Node.js OK: $(node -v)"

# 3. Instalar dependencias npm
echo "[3/5] Instalando dependencias..."
npm install --omit=dev

# 4. Crear .env de forma local y segura
echo "[4/5] Configurando archivo .env..."
CREATE_ENV=1
if [ -f .env ]; then
  read -r -p "Ya existe un archivo .env. ¿Quieres sobrescribirlo? (s/N): " OVERWRITE
  if [[ ! "$OVERWRITE" =~ ^[sS]$ ]]; then
    CREATE_ENV=0
    echo "Se conserva tu .env actual."
  fi
fi

if [ "$CREATE_ENV" -eq 1 ]; then
  echo ""
  echo "Tus claves se guardan SOLO en este telefono (.env con permisos privados 600)."
  echo "Pega tu BOT_TOKEN de @BotFather (no se mostrara al escribir):"
  read -r -s -p "BOT_TOKEN: " BOT_TOKEN_VAL
  echo ""
  read -r -p "ADMIN_CHAT_ID (tu ID numerico de Telegram): " ADMIN_CHAT_ID_VAL
  read -r -p "Margen/Intervalo watcher en segundos [15]: " WATCH_SEC_VAL
  WATCH_SEC_VAL="${WATCH_SEC_VAL:-15}"

  ADMIN_KEY_VAL=$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")
  WEBHOOK_SEC_VAL=$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")

  umask 077
  cat > .env <<EOF
NODE_ENV=production
PORT=3000
TRUST_PROXY=1
BOT_TOKEN=${BOT_TOKEN_VAL}
ADMIN_CHAT_ID=${ADMIN_CHAT_ID_VAL}
ADMIN_API_KEY=${ADMIN_KEY_VAL}
ENABLE_BOT_POLLING=true
WATCH_INTERVAL_SEC=${WATCH_SEC_VAL}
WATCHER_ALERT_MODE=reply
AUTO_OPEN_RECARVEN=false
AUTO_CLIPBOARD_RECEIPT=true
RECARVEN_APP_PACKAGE=
BOT_WEBHOOK_SECRET=
PUBLIC_BASE_URL=
DB_PATH=./data/recarven.sqlite
FX_REFRESH_MINUTES=30
JD_API_MODE=test
JD_API_KEY=
JD_API_BASE_URL=https://juegodigital.store/jd-api/v1
JD_WEBHOOK_SECRET=
JD_AUTO_SEND_ON_VERIFY=false
EOF
  chmod 600 .env
  echo ""
  echo "Archivo .env creado correctamente (permisos 600)."
  echo "GUARDA ESTA CLAVE para entrar al panel /admin:"
  echo "  ADMIN_API_KEY: ${ADMIN_KEY_VAL}"
  echo ""
fi

# 5. Compatibilidad con instalacion existente ~/recarven_bot (sin borrar nada)
LEGACY_DIR="${HOME}/recarven_bot"
LEGACY_CAT="${LEGACY_DIR}/data/catalogo_recarven-v4.json"
if [ -d "$LEGACY_DIR" ]; then
  echo ""
  echo "Detectada tu carpeta actual: ${LEGACY_DIR}"
  echo "No se borrara ni modificara ninguno de tus archivos Python ni miniapp/."
  if [ -f "$LEGACY_CAT" ] && [ ! "$LEGACY_CAT" -ef ./catalogo_recarven-v4.json ]; then
    if node -e "JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'))" "$LEGACY_CAT" >/dev/null 2>&1; then
      if [ ! -f ./catalogo_recarven-v4.json ] || [ "$LEGACY_CAT" -nt ./catalogo_recarven-v4.json ]; then
        [ -f ./catalogo_recarven-v4.json ] && cp -f ./catalogo_recarven-v4.json ./catalogo_recarven-v4.json.bak
        cp -f "$LEGACY_CAT" ./catalogo_recarven-v4.json
        echo "Catalogo sincronizado desde ${LEGACY_CAT}"
      else
        echo "Tu catalogo local de TeraVen ya esta al dia."
      fi
    else
      echo "Aviso: ${LEGACY_CAT} no es JSON valido; se conserva tu catalogo local."
    fi
  fi
fi

# 6. Validar sintaxis de todos los modulos y permisos de scripts
echo "[5/5] Verificando modulos..."
mkdir -p data/logs data/run data/proofs
chmod 700 data data/logs data/run data/proofs 2>/dev/null || true
chmod +x start-teraven.sh stop-teraven.sh setup-termux.sh 2>/dev/null || true
npm run build

echo ""
echo "========================================"
echo "  Configuracion lista!"
echo "========================================"
if command -v tmux >/dev/null 2>&1 && tmux has-session -t recarven 2>/dev/null; then
  echo "IMPORTANTE: Tienes activa la sesion tmux 'recarven'."
  echo "Si usa el mismo BOT_TOKEN (@Rcarvene_app_bot), detenla antes de iniciar TeraVen"
  echo "para evitar error 409 Conflict en Telegram:"
  echo "     tmux kill-session -t recarven"
  echo ""
fi
echo "1) Instala Termux:API desde F-Droid y activa:"
echo "   Ajustes -> Apps -> Acceso especial -> Acceso a notificaciones -> Termux:API"
echo "2) Desactiva la optimizacion de bateria para Termux y Termux:API."
echo "3) Inicia los 3 servicios gratis con:"
echo "     ./start-teraven.sh"
echo "4) Para detenerlos:"
echo "     ./stop-teraven.sh"
echo "5) Panel local: http://localhost:3000/admin"
echo ""
