import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// Clean dist/ safely
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

// Public static entry points ONLY (never copy .env, data/, or wholesale catalog JSON)
for (const file of ['index.html', 'admin.html']) {
  const src = path.join(rootDir, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(distDir, file));
  }
}

// Copy public brand images and product logos
copyDir(path.join(rootDir, 'src', 'assets', 'images'), path.join(distDir, 'assets', 'images'));
copyDir(path.join(rootDir, 'src', 'assets', 'logos'), path.join(distDir, 'assets', 'logos'));

// Generate runtime API base URL config (configured via GitHub variable TERAVEN_API_BASE)
const rawApiBase = String(process.env.TERAVEN_API_BASE || '').trim().replace(/\/+$/, '');
const safeApiBase = /^https?:\/\/[a-z0-9.-]+(:\d+)?(\/[a-z0-9._/-]*)?$/i.test(rawApiBase)
  ? rawApiBase
  : '';
fs.writeFileSync(
  path.join(distDir, 'teraven-config.js'),
  `window.TERAVEN_API_BASE = ${JSON.stringify(safeApiBase)};\n`,
  'utf8'
);

// Prevent Jekyll from ignoring files on GitHub Pages
fs.writeFileSync(path.join(distDir, '.nojekyll'), '', 'utf8');

console.log(`GitHub Pages build listo en ./dist (TERAVEN_API_BASE=${safeApiBase || '(mismo origen)'})`);
