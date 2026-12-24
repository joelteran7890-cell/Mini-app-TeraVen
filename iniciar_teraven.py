#!/usr/bin/env python3
"""
TeraVen — Lanzador y vigilante 24/7 automático para Termux (Android).

Un solo comando deja todo en línea y lo mantiene activo automáticamente:
  python iniciar_teraven.py           -> Inicia todo + túnel HTTPS + vigilante 24/7
  python iniciar_teraven.py --status  -> Revisa estado de cada proceso y del túnel
  python iniciar_teraven.py --stop    -> Detiene todos los servicios (incluido el vigilante)

No requiere librerías externas (solo Python 3 estándar).
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
ENV_FILE = BASE_DIR / ".env"
DATA_DIR = BASE_DIR / "data"
LOG_DIR = DATA_DIR / "logs"
RUN_DIR = DATA_DIR / "run"
LOCAL_CATALOG = BASE_DIR / "catalogo_recarven-v4.json"
LEGACY_CATALOG = Path.home() / "recarven_bot" / "data" / "catalogo_recarven-v4.json"

TRYCLOUDFLARE_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com", re.IGNORECASE)
# guardian siempre se detiene primero para no reanimar procesos durante --stop
PROCS_ORDER_STOP = ("guardian", "cloudflared", "watcher", "bot", "server")
_STOP_REQUESTED = False


def _on_sigterm(_signum: int, _frame: object) -> None:
    global _STOP_REQUESTED
    _STOP_REQUESTED = True


def print_banner() -> None:
    print("========================================")
    print("  TeraVen · Inicio automático 24/7")
    print("========================================")


def ensure_dirs() -> None:
    for d in (DATA_DIR, LOG_DIR, RUN_DIR, DATA_DIR / "proofs"):
        d.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass


def load_env(path: Path) -> dict[str, str]:
    env: dict[str, str] = {}
    if not path.is_file():
        return env
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        env[key] = val
    return env


def update_env_key(path: Path, key: str, value: str) -> None:
    """Actualiza una clave en .env de forma atómica manteniendo permisos 600."""
    lines = path.read_text(encoding="utf-8").splitlines() if path.is_file() else []
    replaced = False
    new_lines: list[str] = []
    for line in lines:
        stripped = line.lstrip()
        if stripped.startswith(f"{key}=") and not stripped.startswith("#"):
            new_lines.append(f"{key}={value}")
            replaced = True
        else:
            new_lines.append(line)
    if not replaced:
        new_lines.append(f"{key}={value}")

    tmp_path = path.with_suffix(".env.tmp")
    tmp_path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
    try:
        os.chmod(tmp_path, 0o600)
    except OSError:
        pass
    os.replace(tmp_path, path)
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def pid_file(name: str) -> Path:
    return RUN_DIR / f"{name}.pid"


def log_file(name: str) -> Path:
    return LOG_DIR / f"{name}.log"


def read_pid(name: str) -> int | None:
    pf = pid_file(name)
    if not pf.is_file():
        return None
    try:
        pid = int(pf.read_text(encoding="utf-8").strip())
        return pid if pid > 0 else None
    except (ValueError, OSError):
        return None


def is_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def stop_proc(name: str, quiet: bool = False) -> None:
    pid = read_pid(name)
    if pid and is_alive(pid):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        for _ in range(15):
            if not is_alive(pid):
                break
            time.sleep(0.15)
        if is_alive(pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        if not quiet:
            print(f"- {name} detenido (PID {pid})")
    elif not quiet:
        print(f"- {name} no estaba activo")
    try:
        pid_file(name).unlink(missing_ok=True)
    except OSError:
        pass


def stop_legacy_tmux_warning() -> None:
    """Detecta si bot_recarven.py sigue activo para evitar 409 Conflict."""
    if shutil.which("pgrep") is None:
        return
    try:
        res = subprocess.run(
            ["pgrep", "-f", r"bot_recarven\.py"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
        )
        if res.returncode == 0:
            print("AVISO: 'bot_recarven.py' sigue activo.")
            print("Si usa el mismo BOT_TOKEN, Telegram dará error 409 Conflict.")
            print("Detén tu sesión anterior con: tmux kill-session -t recarven")
            print("")
    except (OSError, subprocess.SubprocessError):
        pass


def acquire_wake_lock() -> None:
    if shutil.which("termux-wake-lock"):
        try:
            subprocess.run(["termux-wake-lock"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        except (OSError, subprocess.SubprocessError):
            pass


def release_wake_lock() -> None:
    if shutil.which("termux-wake-unlock"):
        try:
            subprocess.run(["termux-wake-unlock"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        except (OSError, subprocess.SubprocessError):
            pass


def sync_legacy_catalog() -> None:
    if not LEGACY_CATALOG.is_file():
        return
    try:
        if LOCAL_CATALOG.exists() and os.path.samefile(LEGACY_CATALOG, LOCAL_CATALOG):
            return
    except OSError:
        pass
    try:
        if LOCAL_CATALOG.is_file() and LEGACY_CATALOG.stat().st_mtime <= LOCAL_CATALOG.stat().st_mtime:
            return
        json.loads(LEGACY_CATALOG.read_text(encoding="utf-8"))
        shutil.copy2(LEGACY_CATALOG, LOCAL_CATALOG)
        print("+ Catálogo actualizado desde ~/recarven_bot/data/catalogo_recarven-v4.json")
    except (OSError, json.JSONDecodeError, ValueError):
        print("AVISO: No se pudo sincronizar el catálogo antiguo; se mantiene el local.")


def spawn_bg(name: str, cmd: list[str], extra_env: dict[str, str] | None = None, truncate_log: bool = False) -> int:
    lf = log_file(name)
    mode = "w" if truncate_log else "a"
    env = os.environ.copy()
    if extra_env:
        env.update(extra_env)

    with open(lf, mode, encoding="utf-8") as log_fp:
        proc = subprocess.Popen(
            cmd,
            cwd=str(BASE_DIR),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_fp,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
    pid_file(name).write_text(f"{proc.pid}\n", encoding="utf-8")
    return proc.pid


def wait_for_health(port: int, timeout_sec: float = 20.0) -> bool:
    url = f"http://127.0.0.1:{port}/api/health"
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.5)
    return False


def check_public_tunnel_ok(public_url: str, timeout_sec: float = 8.0) -> bool:
    if not public_url.startswith("https://"):
        return False
    url = f"{public_url.rstrip('/')}/api/health"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return resp.status == 200
    except Exception:
        return False


def wait_for_cloudflared_url(timeout_sec: float = 40.0) -> str | None:
    lf = log_file("cloudflared")
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if _STOP_REQUESTED:
            return None
        if lf.is_file():
            try:
                content = lf.read_text(encoding="utf-8", errors="ignore")
                match = TRYCLOUDFLARE_RE.search(content)
                if match:
                    return match.group(0).rstrip("/")
            except OSError:
                pass
        if not is_alive(read_pid("cloudflared")):
            return None
        time.sleep(0.6)
    return None


def tg_post(bot_token: str, method: str, payload: dict) -> tuple[bool, str]:
    api_url = f"https://api.telegram.org/bot{bot_token}/{method}"
    req = urllib.request.Request(
        api_url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="ignore"))
            if data.get("ok"):
                return True, "ok"
            return False, str(data.get("description") or "respuesta no válida")
    except urllib.error.HTTPError as err:
        return False, f"HTTP {err.code} al llamar a Telegram"
    except Exception as err:
        return False, str(err)


def set_telegram_menu_button(bot_token: str, public_url: str) -> tuple[bool, str]:
    ok, msg = tg_post(
        bot_token,
        "setChatMenuButton",
        {
            "menu_button": {
                "type": "web_app",
                "text": "TeraVen",
                "web_app": {"url": public_url},
            }
        },
    )
    return (True, "Botón 'TeraVen' vinculado en Telegram") if ok else (False, msg)


def send_admin_alert(bot_token: str, admin_chat_id: str, text: str, web_app_url: str | None = None) -> None:
    if not bot_token or not admin_chat_id:
        return
    payload: dict = {
        "chat_id": admin_chat_id,
        "text": text,
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
    }
    if web_app_url and web_app_url.startswith("https://"):
        payload["reply_markup"] = {
            "inline_keyboard": [[{"text": "Abrir tienda TeraVen", "web_app": {"url": web_app_url}}]]
        }
    tg_post(bot_token, "sendMessage", payload)


def start_tunnel_and_bind(port: int, bot_token: str) -> str | None:
    if not shutil.which("cloudflared"):
        return None
    stop_proc("cloudflared", quiet=True)
    spawn_bg(
        "cloudflared",
        ["cloudflared", "tunnel", "--no-autoupdate", "--url", f"http://localhost:{port}"],
        truncate_log=True,
    )
    detected_url = wait_for_cloudflared_url(timeout_sec=40.0)
    if not detected_url:
        return None
    update_env_key(ENV_FILE, "PUBLIC_BASE_URL", detected_url)
    set_telegram_menu_button(bot_token, detected_url)
    return detected_url


def log_guardian(msg: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


def cmd_guardian() -> int:
    signal.signal(signal.SIGTERM, _on_sigterm)
    signal.signal(signal.SIGINT, _on_sigterm)

    env = load_env(ENV_FILE)
    bot_token = env.get("BOT_TOKEN", "").strip()
    admin_chat_id = env.get("ADMIN_CHAT_ID", "").strip()
    port_raw = env.get("PORT", "3000").strip()
    port = int(port_raw) if port_raw.isdigit() else 3000
    public_url = env.get("PUBLIC_BASE_URL", "").strip()
    has_cf = shutil.which("cloudflared") is not None

    log_guardian("Vigilante 24/7 TeraVen iniciado.")
    server_fail_streak = 0
    tunnel_fail_streak = 0
    last_tunnel_check = time.monotonic()
    tunnel_backoff_until = 0.0
    pending_outage_notice = False

    while not _STOP_REQUESTED:
        for _ in range(15):
            if _STOP_REQUESTED:
                break
            time.sleep(1)
        if _STOP_REQUESTED:
            break

        # 1. Vigilar servidor HTTP/SQLite
        srv_alive = is_alive(read_pid("server"))
        srv_healthy = wait_for_health(port, timeout_sec=3.0) if srv_alive else False
        if srv_alive and srv_healthy:
            server_fail_streak = 0
        else:
            server_fail_streak += 1
            if not srv_alive or server_fail_streak >= 3:
                log_guardian("Servidor caído o sin respuesta. Reiniciando server.js...")
                stop_proc("server", quiet=True)
                new_pid = spawn_bg("server", ["node", "server.js"])
                if wait_for_health(port, timeout_sec=15.0):
                    server_fail_streak = 0
                    log_guardian(f"Servidor recuperado (PID {new_pid}).")
                    send_admin_alert(
                        bot_token,
                        admin_chat_id,
                        "⚠️ <b>TeraVen · Servidor reiniciado</b>\nEl servidor local dejó de responder y fue restaurado automáticamente.",
                        public_url or None,
                    )

        # 2. Vigilar bot de Telegram (Long Polling)
        if not is_alive(read_pid("bot")):
            log_guardian("Bot de Telegram detenido. Reiniciando...")
            bot_pid = spawn_bg(
                "bot",
                ["node", "termux-polling-bot.js"],
                extra_env={"PUBLIC_BASE_URL": public_url} if public_url else None,
            )
            log_guardian(f"Bot reiniciado (PID {bot_pid}).")
            send_admin_alert(
                bot_token,
                admin_chat_id,
                "⚠️ <b>TeraVen · Bot reiniciado</b>\nEl proceso de notificaciones y botones de Telegram fue restaurado.",
            )

        # 3. Vigilar monitor de pagos (Termux:API)
        if not is_alive(read_pid("watcher")):
            log_guardian("Watcher de pagos detenido. Reiniciando...")
            w_pid = spawn_bg("watcher", ["node", "termux-payment-watcher.js"])
            log_guardian(f"Watcher reiniciado (PID {w_pid}).")
            send_admin_alert(
                bot_token,
                admin_chat_id,
                "⚠️ <b>TeraVen · Monitor de pagos reiniciado</b>\nEl lector de notificaciones Termux:API volvió a quedar activo.",
            )

        # 4. Vigilar túnel HTTPS cloudflared y auto-reconectar si cae
        if has_cf:
            now = time.monotonic()
            cf_alive = is_alive(read_pid("cloudflared"))
            need_probe = (now - last_tunnel_check) >= 45.0
            tunnel_broken = not cf_alive

            if cf_alive and need_probe:
                last_tunnel_check = now
                if check_public_tunnel_ok(public_url, timeout_sec=8.0):
                    tunnel_fail_streak = 0
                else:
                    tunnel_fail_streak += 1
                    log_guardian(f"Fallo de verificación pública del túnel ({tunnel_fail_streak}/2).")
                    if tunnel_fail_streak >= 2:
                        tunnel_broken = True

            if tunnel_broken and now >= tunnel_backoff_until:
                acquire_wake_lock()
                log_guardian("Túnel HTTPS caído. Reconectando cloudflared...")
                new_url = start_tunnel_and_bind(port, bot_token)
                if new_url:
                    public_url = new_url
                    tunnel_fail_streak = 0
                    last_tunnel_check = time.monotonic()
                    tunnel_backoff_until = 0.0

                    # Reiniciar el bot para que el botón /start apunte al nuevo HTTPS
                    stop_proc("bot", quiet=True)
                    spawn_bg(
                        "bot",
                        ["node", "termux-polling-bot.js"],
                        extra_env={"PUBLIC_BASE_URL": public_url},
                    )
                    reason = "tras corte de red" if pending_outage_notice else "automáticamente"
                    pending_outage_notice = False
                    log_guardian(f"Túnel HTTPS reconectado: {public_url}")
                    send_admin_alert(
                        bot_token,
                        admin_chat_id,
                        (
                            f"🔄 <b>TeraVen · Túnel HTTPS reconectado</b>\n"
                            f"El enlace anterior cayó y se restauró {reason}.\n\n"
                            f"Nueva URL activa:\n<code>{html.escape(public_url)}</code>"
                        ),
                        public_url,
                    )
                else:
                    tunnel_backoff_until = time.monotonic() + 45.0
                    if not pending_outage_notice:
                        pending_outage_notice = True
                        log_guardian("No se pudo abrir nuevo túnel (posible falta de internet). Reintentando en 45s...")
                        send_admin_alert(
                            bot_token,
                            admin_chat_id,
                            "⚠️ <b>TeraVen · Túnel HTTPS desconectado</b>\nNo se pudo obtener enlace de Cloudflare. El vigilante seguirá reintentando automáticamente.",
                        )

    log_guardian("Vigilante 24/7 TeraVen detenido limpiamente.")
    return 0


def cmd_stop() -> int:
    print_banner()
    for name in PROCS_ORDER_STOP:
        stop_proc(name)
    release_wake_lock()
    print("\nTodos los servicios de TeraVen fueron detenidos.")
    return 0


def cmd_status() -> int:
    print_banner()
    env = load_env(ENV_FILE)
    port_raw = (env.get("PORT", "3000") or "3000").strip()
    port = int(port_raw) if port_raw.isdigit() else 3000
    for name in ("server", "bot", "watcher", "cloudflared", "guardian"):
        pid = read_pid(name)
        state = f"ACTIVO (PID {pid})" if is_alive(pid) else "detenido"
        print(f"• {name:<12}: {state}")
    public_url = env.get("PUBLIC_BASE_URL", "").strip()
    print(f"• URL pública : {public_url or '(sin configurar)'}")
    print(f"• Salud local : {'OK' if wait_for_health(port, timeout_sec=2.0) else 'sin respuesta'}")
    print(f"• Panel admin : http://localhost:{port}/admin")
    return 0


def cmd_start() -> int:
    print_banner()

    if not ENV_FILE.is_file():
        print("No se encontró el archivo .env.")
        print("Ejecuta primero: bash setup-termux.sh")
        return 1

    if shutil.which("node") is None:
        print("Error: Node.js no está instalado (ejecuta: pkg install nodejs-lts -y).")
        return 1

    env = load_env(ENV_FILE)
    bot_token = env.get("BOT_TOKEN", "").strip()
    admin_chat_id = env.get("ADMIN_CHAT_ID", "").strip()
    if not bot_token or not admin_chat_id:
        print("Faltan BOT_TOKEN o ADMIN_CHAT_ID en tu .env.")
        print("Ejecuta: bash setup-termux.sh")
        return 1

    port_raw = env.get("PORT", "3000").strip()
    port = int(port_raw) if port_raw.isdigit() else 3000

    ensure_dirs()
    stop_legacy_tmux_warning()
    sync_legacy_catalog()
    acquire_wake_lock()

    # Reinicio limpio de todos los procesos para evitar instancias duplicadas o URL vieja
    print("[1/6] Limpiando procesos anteriores...")
    for name in PROCS_ORDER_STOP:
        stop_proc(name)

    # 1. Servidor local + SQLite + tasa automática
    print(f"\n[2/6] Iniciando servidor local en puerto {port}...")
    srv_pid = spawn_bg("server", ["node", "server.js"])
    if wait_for_health(port, timeout_sec=20.0):
        print(f"+ server activo (PID {srv_pid}) -> http://localhost:{port}")
    else:
        print(f"AVISO: server (PID {srv_pid}) aún no responde. Revisa: tail -n 30 data/logs/server.log")

    # 2. Túnel HTTPS gratuito con cloudflared
    public_url = env.get("PUBLIC_BASE_URL", "").strip()
    if shutil.which("cloudflared"):
        print("\n[3/6] Abriendo túnel HTTPS gratis con cloudflared...")
        detected_url = start_tunnel_and_bind(port, bot_token)
        if detected_url:
            public_url = detected_url
            env["PUBLIC_BASE_URL"] = public_url
            print(f"+ Túnel activo (PID {read_pid('cloudflared')}): {public_url}")
        else:
            print("AVISO: No se detectó URL HTTPS en 40s. Revisa: tail -n 30 data/logs/cloudflared.log")
    else:
        print("\n[3/6] AVISO: 'cloudflared' no está instalado.")
        print("Instálalo con: pkg install cloudflared -y")
        print("Se conserva la PUBLIC_BASE_URL actual del .env.")

    # 3. Vincular botón de menú en Telegram automáticamente (sin usar @BotFather)
    if public_url.startswith("https://"):
        print("\n[4/6] Vinculando Mini App al botón de menú de Telegram...")
        ok, msg = set_telegram_menu_button(bot_token, public_url)
        print(("+ " if ok else "AVISO: ") + msg)
    else:
        print("\n[4/6] Omitido enlace automático en Telegram (falta URL HTTPS).")

    # 4. Iniciar bot de Telegram y detector de notificaciones Termux:API
    print("\n[5/6] Iniciando bot de Telegram y monitor de pagos...")
    bot_pid = spawn_bg(
        "bot",
        ["node", "termux-polling-bot.js"],
        extra_env={"PUBLIC_BASE_URL": public_url} if public_url else None,
    )
    watcher_pid = spawn_bg("watcher", ["node", "termux-payment-watcher.js"])
    print(f"+ bot activo (PID {bot_pid})")
    print(f"+ watcher activo (PID {watcher_pid})")

    # 5. Iniciar vigilante 24/7 automático en segundo plano
    print("\n[6/6] Activando vigilante 24/7 de auto-reconexión...")
    guard_pid = spawn_bg("guardian", [sys.executable, str(Path(__file__).resolve()), "--guardian"], truncate_log=True)
    print(f"+ guardian 24/7 activo (PID {guard_pid}) -> data/logs/guardian.log")

    print("\n========================================")
    print("  ¡TeraVen está en línea 24/7!")
    print("========================================")
    if public_url:
        print(f"• Mini App HTTPS : {public_url}")
    print(f"• Panel admin    : http://localhost:{port}/admin")
    print("• Ver estado     : python iniciar_teraven.py --status")
    print("• Detener todo   : python iniciar_teraven.py --stop")
    print("• Ver registros  : tail -f data/logs/guardian.log data/logs/server.log data/logs/bot.log")
    print("")
    return 0


def main() -> int:
    arg = sys.argv[1].strip().lower() if len(sys.argv) > 1 else ""
    if arg in ("--stop", "stop", "detener"):
        return cmd_stop()
    if arg in ("--status", "status", "estado"):
        return cmd_status()
    if arg == "--guardian":
        return cmd_guardian()
    return cmd_start()


if __name__ == "__main__":
    raise SystemExit(main())
