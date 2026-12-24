import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Loads .env synchronously BEFORE other modules (like db.js) read process.env.
 * Existing environment variables take precedence over .env values.
 */
export function loadEnvFile(envPath = path.join(__dirname, '.env')) {
  try {
    if (!fs.existsSync(envPath)) return false;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!Object.prototype.hasOwnProperty.call(process.env, key)) {
        process.env[key] = val;
      }
    }
    return true;
  } catch (err) {
    console.warn(`[env] No se pudo leer ${envPath}:`, err?.message || err);
    return false;
  }
}

loadEnvFile();
