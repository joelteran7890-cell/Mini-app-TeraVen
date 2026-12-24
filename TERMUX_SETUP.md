# Ejecutar TeraVen gratis en Termux (Android + Termux:API + Telegram)

TeraVen funciona **sin suscripciones ni planes de pago**: servidor local con SQLite nativo (`node:sqlite`), bot de Telegram por **Long Polling** y lector local de notificaciones bancarias usando **Termux:API**.

Si prefieres actualizar la interfaz de la Mini App desde GitHub sin tocar Termux, consulta **`GITHUB_DEPLOY.md`**.

## Inicio rápido (un solo comando)

**Primera vez:**
```bash
cd ~/teraven
bash setup-termux.sh
```

**Cada vez que se cierre Termux o quieras encender todo automático:**
```bash
cd ~/teraven
python iniciar_teraven.py
```

Otros comandos útiles:
```bash
python iniciar_teraven.py --status   # Ver si todo está activo (incluido guardian 24/7)
python iniciar_teraven.py --stop     # Detener todos los servicios
```

## 1. Requisitos gratuitos en tu Android
1. Instala **Termux** y **Termux:API** desde **F-Droid**.
2. En Termux ejecuta:
```bash
pkg update && pkg upgrade -y
pkg install nodejs-lts termux-api -y
node -v   # Debe ser Node 22 o superior
```
3. Concede permiso de **Acceso a notificaciones** a **Termux:API** en *Ajustes → Aplicaciones → Acceso especial → Acceso a notificaciones*.
4. Desactiva la optimización de batería para **Termux** y **Termux:API**.

## 2. Configurar `.env`
Completa únicamente:
- `BOT_TOKEN`: el token de tu bot en `@BotFather`.
- `ADMIN_CHAT_ID`: tu ID numérico de Telegram.
- `ADMIN_API_KEY`: una clave larga secreta para entrar a `/admin`.
- `ENABLE_BOT_POLLING=true` (activa botones y comandos gratis).
- `CORS_ORIGINS=https://tuusuario.github.io` (si publicas la Mini App en GitHub Pages).
- `PROVIDER_NAME`, `PROVIDER_URL`, `PROVIDER_APP_PACKAGE`: opcionales, para el botón/apertura de tu proveedor mayorista.

## 3. Cómo verificar que el monitor de pagos funciona bien
```bash
python iniciar_teraven.py --status
tail -n 30 data/logs/watcher.log data/logs/bot.log data/logs/server.log data/logs/guardian.log
termux-notification-list
```

- El monitor **ignora** notificaciones de Telegram/Termux/WhatsApp y mensajes propios `TeraVen ·`.
- Solo busca comprobantes del proveedor **después** de que el banco/wallet confirmó el pago (`PROCESSING`).
- Nunca subas tu archivo `.env` ni la carpeta `data/` a GitHub.
