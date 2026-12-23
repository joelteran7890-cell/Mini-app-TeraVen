# Ejecutar TeraVen gratis en Termux (Android + Termux:API + Telegram)

Todo el flujo funciona **sin suscripciones ni planes de pago**: servidor local con SQLite nativo (`node:sqlite`), bot de Telegram por **Long Polling** (no necesitas webhook de pago) y lector local de notificaciones bancarias usando **Termux:API**.

## Inicio rápido (un solo comando)
Si ya tienes tu bot anterior en `~/recarven_bot` (con `bot_recarven.py`, `verificador_pagos.py`, `miniapp/` y `data/catalogo_recarven-v4.json`), pon TeraVen en una carpeta aparte (por ejemplo `~/teraven`) para no borrar nada.

**Primera vez:**
```bash
cd ~/teraven
bash setup-termux.sh
```

**Cada vez que se cierre Termux o quieras encender todo automático (servidor + túnel HTTPS + botón de Telegram + bot + monitor de pagos + vigilante 24/7):**
```bash
cd ~/teraven
python iniciar_teraven.py
```
No necesitas abrir `@BotFather` ni cambiar la URL a mano: `iniciar_teraven.py` obtiene la URL HTTPS de `cloudflared`, actualiza tu `.env` (`chmod 600`), vincula el botón **TeraVen** en Telegram y deja activo un **vigilante 24/7** que reconecta automáticamente el túnel o cualquier servicio si cae y te avisa por Telegram.

Otros comandos útiles:
```bash
python iniciar_teraven.py --status   # Ver si todo está activo (incluido guardian 24/7)
python iniciar_teraven.py --stop     # Detener todos los servicios
```

*(Antes de encender TeraVen por primera vez, detén tu sesión `tmux` anterior si usa el mismo `@Rcarvene_app_bot` con `tmux kill-session -t recarven` para evitar el error `409 Conflict` en Telegram).*

Tanto `setup-termux.sh` como `iniciar_teraven.py` y `start-teraven.sh` sincronizan automáticamente `~/recarven_bot/data/catalogo_recarven-v4.json` si es válido y más reciente, sin tocar tus archivos anteriores.

## 1. Requisitos gratuitos en tu Android
1. Instala **Termux** y **Termux:API** desde **F-Droid** (mismo origen para que se comuniquen correctamente).
2. En Termux ejecuta:
```bash
pkg update && pkg upgrade -y
pkg install nodejs-lts termux-api -y
node -v   # Debe ser Node 22 o superior
```
3. Concede permiso de **Acceso a notificaciones** a la app **Termux:API** en *Ajustes → Aplicaciones → Acceso especial → Acceso a notificaciones*.
4. Desactiva la optimización de batería para **Termux** y **Termux:API**, y mantén el teléfono despierto con:
```bash
termux-wake-lock
```

## 2. Configurar proyecto y `.env`
```bash
npm install
cp .env.example .env
nano .env
```
Completa únicamente:
- `BOT_TOKEN`: el token de tu bot en `@BotFather`.
- `ADMIN_CHAT_ID`: tu ID numérico de Telegram (solo tú podrás aprobar/rechazar órdenes).
- `ADMIN_API_KEY`: una clave larga secreta para entrar a `/admin`.
- `ENABLE_BOT_POLLING=true` (activa los botones **En proceso**, **Completar** y **Rechazar** gratis).

## 3. Iniciar los 3 procesos gratis
Puedes abrir 3 pestañas en Termux (o usar `pm2` / `tmux`):

```bash
# Proceso 1: Tienda + Panel /admin + Tasa automática BCV/Paralelo
npm start

# Proceso 2: Bot de Telegram gratis (botones y comandos /pendientes, /tasa, /resumen, /nota, /bateria)
npm run bot

# Proceso 3: Detector de pagos bancarios / Binance vía Termux:API
npm run watcher
```

## 4. Exponer la Mini App con HTTPS gratis (opcional)
Telegram exige HTTPS para abrir la Mini App desde el botón del menú. Puedes usar un túnel gratuito de Cloudflare (`cloudflared tunnel --url http://localhost:3000`).

## 5. Notas de seguridad
- **No uses** el watcher para aprobar dinero a ciegas: cuando detecta una posible coincidencia de **monto o referencia**, solo te avisa en Telegram con botones para que confirmes en un toque antes de ejecutar la recarga en Recarven.
- El detector **nunca guarda el texto completo** de tus notificaciones personales; solo guarda un hash SHA-256 para evitar alertas duplicadas.
- Nunca subas tu archivo `.env` ni la carpeta `data/` a GitHub.
