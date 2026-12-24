# Despliegue gratuito de TeraVen en GitHub Pages + Termux

GitHub Pages publica la **Mini App** (`index.html`, `admin.html`, imágenes y logos) **gratis, con HTTPS y actualización automática** cada vez que haces `push` a `main`. Como GitHub Pages es estático, **Termux** (o un backend Node) se encarga únicamente de la API, base de datos SQLite, el bot de Telegram y la lectura de pagos bancarios con Termux:API.

> **Seguridad:** el build (`npm run build:pages`) **no** sube `.env`, ni `data/`, ni `catalogo_teraven-v4.json` (solo el frontend público y sus logos).

## 1. Subir el repositorio a GitHub
1. Conecta o sube este proyecto a tu repositorio en GitHub (rama `main`).
2. Ve a **Settings → Pages → Build and deployment → Source** y selecciona **GitHub Actions**.

## 2. Vincular tu backend (API en Termux o nube)
1. En GitHub ve a **Settings → Secrets and variables → Actions → Variables → New repository variable**:
   - **Name:** `TERAVEN_API_BASE`
   - **Value:** la URL HTTPS de tu servidor/túnel (sin `/` al final), por ejemplo: `https://tu-tunel.trycloudflare.com`
2. En el `.env` de Termux agrega tu origen de GitHub Pages para habilitar CORS:
   ```env
   CORS_ORIGINS=https://tuusuario.github.io
   PUBLIC_BASE_URL=https://tuusuario.github.io/tu-repositorio/
   ```
3. Ve a la pestaña **Actions** en GitHub y ejecuta **Deploy TeraVen Mini App to GitHub Pages** (o haz un `push` a `main`).

## 3. En Termux (solo automatización de pagos y bot)
1. Ejecuta:
   ```bash
   bash setup-termux.sh
   python iniciar_teraven.py
   ```
2. Mantén en `.env` los ajustes recomendados para evitar falsos positivos:
   - `WATCHER_ALERT_MODE=reply`
   - `AUTO_OPEN_PROVIDER=false` (pon `true` solo si instalas `PROVIDER_APP_PACKAGE` o `PROVIDER_URL`)
   - `EXTRA_BANK_PACKAGES=` (si tu banco notifica por SMS, añade el paquete tras verlo con `termux-notification-list`)
   - `JD_API_MODE=test` mientras pruebas (`production` cuando operes real).

## 4. Actualizar la Mini App sin tocar Termux
- Cualquier cambio de diseño, textos, logos o preguntas frecuentes se sube a `main` en GitHub y **se actualiza solo en ~30 segundos** en Telegram.
- Solo reinicia Termux cuando cambies scripts backend (`server.js`, `termux-*.js`, `db.js`, `fx.js`, `catalogo_teraven-v4.json`).
