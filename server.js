'use strict';
/*
 * Gramora AI server — Pterodactyl NodeJs egg ("Sobat").
 *
 * Dijalankan panel sebagai `npm start` -> `node server.js`.
 * Tugas skrip ini:
 *   1. Pastikan binary llama-server ada (unduh + ekstrak kalau belum ada).
 *   2. Pastikan file model GGUF v190 ada dan utuh (unduh 6 bagian, gabung,
 *      verifikasi SHA-256; ulangi dari nol kalau tidak cocok).
 *   3. Jalankan llama-server di 0.0.0.0:<port> dan jaga tetap hidup
 *      (restart otomatis kalau crash, maks 5x).
 *
 * Yang dibutuhkan dari panel: CMD_RUN = "npm start" (sudah default),
 * port dari env SERVER_PORT (alokasi panel) atau 3297.
 * Tidak ada dependensi npm — hanya modul bawaan Node.
 */

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOME = __dirname;
const BIN_DIR = path.join(HOME, 'bin');
const BIN = path.join(BIN_DIR, 'llama-server');
process.env.LD_LIBRARY_PATH = BIN_DIR;
const MODEL = path.join(HOME, 'muse-qwen3-1.7b-q4_k_m.gguf');
const MODEL_SHA256 = '79cddf5c0f6e46d1eedfd5d0a57bf0a7b1bc55875634b62ffaaa5ee3e3993d35';
const MODEL_SIZE = 1107409312;
const PARTS = ['001', '002', '003', '004', '005', '006'];

const LLAMA_URL =
  'https://github.com/ggml-org/llama.cpp/releases/download/b12864/llama-b12864-bin-ubuntu-x64.tar.gz';
const MODEL_BASE =
  'https://github.com/tentenbungko-ux/gramora-speak-releases/releases/download/model-v195';

const PORT = process.env.SERVER_PORT || '3297';
const CTX_SIZE = process.env.CTX_SIZE || '2048';
const THREADS = process.env.THREADS || '2';

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} -> exit ${code}`));
    });
  });
}

function runQuiet(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, (err) => resolve(!err));
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function download(url, dest) {
  // curl menangani redirect GitHub (-L) dan lanjutkan unduhan (-C -).
  log(`unduh: ${url} -> ${dest}`);
  await run('curl', ['-sL', '--retry', '3', '-C', '-', '-o', dest, url]);
  const size = fs.statSync(dest).size;
  log(`selesai: ${dest} (${size} byte)`);
  return size;
}

function findFile(dir, name, depth) {
  if (depth < 0) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = findFile(full, name, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

async function ensureBinary() {
  if (fs.existsSync(BIN)) {
    log('binary llama-server sudah ada, lewati unduh.');
    return;
  }
  log('binary llama-server belum ada — mengunduh...');
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const tmpTar = path.join(HOME, 'llama.tar.gz');
  const tmpDir = path.join(HOME, 'llama-extract');
  await download(LLAMA_URL, tmpTar);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  log('ekstrak arsip llama.cpp...');
  await run('tar', ['-xzf', tmpTar, '-C', tmpDir]);
  const found = findFile(tmpDir, 'llama-server', 3);
  if (!found) throw new Error('llama-server tidak ditemukan di dalam arsip.');
  fs.copyFileSync(found, BIN);
  fs.chmodSync(BIN, 0o755);
  // Binary llama.cpp ditautkan dinamis — salin semua .so pendamping ke bin/
  // (kalau tidak, llama-server gagal jalan dengan exit 127).
  await run('sh', ['-c', 'find ' + tmpDir + ' -name "*.so*" -exec cp {} ' + BIN_DIR + '/ \\; || true']);
  fs.rmSync(tmpTar, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  log('binary siap, cek versi:');
  await run(BIN, ['--version']).catch(() => log('cek versi gagal — lanjut saja.'));
}

async function mergeParts() {
  log('gabung 6 bagian model...');
  const out = fs.createWriteStream(MODEL);
  for (const part of PARTS) {
    const partFile = `${MODEL}.${part}`;
    await new Promise((resolve, reject) => {
      const input = fs.createReadStream(partFile);
      input.on('error', reject);
      input.on('end', resolve);
      input.pipe(out, { end: false });
    });
  }
  await new Promise((resolve) => out.end(resolve));
  log(`model tergabung: ${fs.statSync(MODEL).size} byte`);
}

async function ensureModel() {
  if (fs.existsSync(MODEL)) {
    const size = fs.statSync(MODEL).size;
    if (size === MODEL_SIZE) {
      log('model sudah ada, verifikasi SHA-256...');
      const hash = await sha256File(MODEL);
      if (hash === MODEL_SHA256) {
        log('SHA-256 cocok — model utuh.');
        return;
      }
      log(`SHA-256 TIDAK cocok (${hash}) — unduh ulang dari nol.`);
    } else {
      log(`ukuran model salah (${size} byte, harus ${MODEL_SIZE}) — unduh ulang.`);
    }
    fs.rmSync(MODEL, { force: true });
  }
  log('unduh model v195 (6 bagian, total ~1,1 GB, sekali saja)...');
  for (const part of PARTS) {
    const dest = `${MODEL}.${part}`;
    if (fs.existsSync(dest)) {
      log(`bagian ${part} sudah ada, lanjutkan...`);
    }
    await download(`${MODEL_BASE}/muse-qwen3-1.7b-q4_k_m.gguf.${part}`, dest);
  }
  await mergeParts();
  for (const part of PARTS) fs.rmSync(`${MODEL}.${part}`, { force: true });
  const hash = await sha256File(MODEL);
  if (hash !== MODEL_SHA256) {
    fs.rmSync(MODEL, { force: true });
    throw new Error(`SHA-256 model tetap tidak cocok setelah unduh (${hash}).`);
  }
  log('SHA-256 cocok — model v195 siap.');
}

function startLlama() {
  return new Promise((resolve) => {
    const args = [
      '-m', MODEL,
      '--host', '0.0.0.0',
      '--port', String(PORT),
      '--ctx-size', String(CTX_SIZE),
      '-t', String(THREADS),
      '-n', '512',
    ];
    log(`jalankan: ${BIN} ${args.join(' ')}`);
    const child = spawn(BIN, args, { stdio: 'inherit' });
    child.on('error', (err) => {
      log(`gagal menjalankan llama-server: ${err.message}`);
      resolve(err.code || 1);
    });
    child.on('close', (code) => {
      log(`llama-server berhenti (exit ${code}).`);
      resolve(code);
    });
    const shutdown = () => {
      log('menerima sinyal berhenti — matikan llama-server...');
      child.kill('SIGTERM');
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
}

async function main() {
  log('=== Gramora AI server mulai ===');
  log(`port=${PORT} ctx=${CTX_SIZE} threads=${THREADS}`);
  if (!(await runQuiet('curl', ['--version']))) {
    throw new Error('curl tidak ditemukan di container ini — tidak bisa mengunduh.');
  }
  if (!(await runQuiet('tar', ['--version']))) {
    throw new Error('tar tidak ditemukan di container ini — tidak bisa mengekstrak.');
  }
  await ensureBinary();
  await ensureModel();
  let restarts = 0;
  for (;;) {
    const code = await startLlama();
    if (code === 0) {
      log('llama-server berhenti normal.');
      return;
    }
    restarts += 1;
    if (restarts > 5) {
      log('llama-server crash 5x berturut-turut — berhenti, cek log di atas.');
      process.exit(1);
    }
    log(`restart llama-server dalam 5 detik (percobaan ${restarts}/5)...`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

main().catch((err) => {
  log(`FATAL: ${err.message}`);
  process.exit(1);
});
