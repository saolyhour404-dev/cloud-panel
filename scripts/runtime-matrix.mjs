#!/usr/bin/env node
/**
 * Real runtime/version matrix test for Cloud Panel.
 * Creates throwaway ZIP projects, deploys them through the real API + queue + agent + Docker,
 * waits for health checks, records results/logs, then deletes the projects (containers + volumes).
 *
 * Usage:
 *   CP_URL=http://localhost:8000 CP_TOKEN=<personal token> node scripts/runtime-matrix.mjs
 *   RT_FILTER='^(node|next|react):' RT_GROUPS=core node scripts/runtime-matrix.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const archiver = require('../apps/cli/node_modules/archiver');

const API = (process.env.CP_URL || 'http://localhost:8000').replace(/\/+$/, '');
const TOKEN = process.env.CP_TOKEN || (fs.existsSync('data/rt-token.txt') ? fs.readFileSync('data/rt-token.txt', 'utf8').trim() : '');
if (!TOKEN) { console.error('Missing CP_TOKEN (or data/rt-token.txt)'); process.exit(2); }
const filter = process.env.RT_FILTER ? new RegExp(process.env.RT_FILTER) : null;
const groups = (process.env.RT_GROUPS || 'all').split(',').map((s) => s.trim()).filter(Boolean);
const logDir = path.join('data', 'runtime-matrix-logs');
fs.mkdirSync(logDir, { recursive: true });
const resultsFile = path.join('data', 'runtime-matrix-results.json');
const previousResults = (() => {
  if (!process.env.RT_APPEND && !process.env.RT_RESUME) return [];
  try { return JSON.parse(fs.readFileSync(resultsFile, 'utf8')); } catch { return []; }
})();

async function api(method, apiPath, { body, formData, timeout = 120000 } = {}) {
  const headers = { Authorization: `Bearer ${TOKEN}`, Accept: 'application/json' };
  let payload;
  if (formData) payload = formData;
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetch(`${API}${apiPath}`, { method, headers, body: payload, signal: controller.signal });
  } finally { clearTimeout(timer); }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
  if (!res.ok) {
    const e = json || {};
    const detail = e.errors ? Object.entries(e.errors).map(([k, v]) => `${k}: ${[].concat(v).join(', ')}`).join('; ') : '';
    const err = new Error(`${method} ${apiPath} -> HTTP ${res.status}: ${detail || e.message || text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function zipFiles(files) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks = [];
    archive.on('data', (c) => chunks.push(c));
    archive.on('warning', (err) => { if (err.code !== 'ENOENT') reject(err); });
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const [name, content] of Object.entries(files)) archive.append(Buffer.isBuffer(content) ? content : Buffer.from(String(content)), { name });
    archive.finalize();
  });
}

// ---- Sample projects -------------------------------------------------------

const jsPackage = (scripts) => JSON.stringify({ name: 'rt-sample', version: '1.0.0', private: true, scripts }, null, 2);
const nodeServer = `const http = require('http');
const port = Number(process.env.PORT) || 3000;
http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok node ' + process.version + ' ' + req.url); }).listen(port, '0.0.0.0');
`;
const fakeBuild = (dir, marker) => `const fs = require('fs'); fs.mkdirSync(${JSON.stringify(dir)}, { recursive: true }); fs.writeFileSync(${JSON.stringify(`${dir}/${marker}`)}, 'built ' + new Date().toISOString()); console.log('build complete');`;
const phpApp = `<?php http_response_code(200); header('Content-Type: text/plain'); echo 'ok php ' . PHP_VERSION . ' ' . $_SERVER['REQUEST_URI'];`;
const pythonApp = `import os, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Type','text/plain'); self.end_headers(); self.wfile.write(b'ok python')
    def log_message(self, *args): pass
socketserver.TCPServer.allow_reuse_address = True
port = int(os.environ.get('PORT', '8000'))
with socketserver.TCPServer(('0.0.0.0', port), H) as s:
    s.serve_forever()
`;
const goApp = `package main
import ("fmt"; "net/http"; "os")
func main() {
  port := os.Getenv("PORT"); if port == "" { port = "8080" }
  http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "ok go") })
  _ = http.ListenAndServe("0.0.0.0:"+port, nil)
}
`;

function sourceFiles(spec) {
  switch (spec.runtime) {
    case 'static': return { 'index.html': '<!doctype html><html><body><h1>ok static</h1></body></html>' };
    case 'node': return {
      'package.json': jsPackage({ build: 'node build.js', start: 'node server.js' }),
      'build.js': fakeBuild('build', 'marker.txt'),
      'server.js': nodeServer,
    };
    case 'next': return {
      'package.json': jsPackage({ build: 'node build.js', start: 'node server.js' }),
      'build.js': fakeBuild('.next', 'BUILD_ID'),
      'server.js': nodeServer,
    };
    case 'react': return {
      'package.json': jsPackage({ build: 'node build.js' }),
      'build.js': `const fs = require('fs'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.html', '<!doctype html><html><body><h1>ok react ' + process.version + '</h1></body></html>'); console.log('vite build complete');`,
    };
    case 'vue': return {
      'package.json': JSON.stringify({
        name: 'rt-vue-sample',
        version: '1.0.0',
        private: true,
        dependencies: { vue: '^3.5.0' },
        devDependencies: { vite: '^6.0.0', '@vitejs/plugin-vue': '^5.0.0' },
        scripts: { build: 'node build.js' },
      }, null, 2),
      'build.js': `const fs = require('fs'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.html', '<!doctype html><html><body><h1>ok vue ' + process.version + '</h1></body></html>'); console.log('vue vite build complete');`,
    };
    case 'telegram_bot_node': return {
      'package.json': JSON.stringify({ name: 'rt-bot-node', version: '1.0.0', private: true, main: 'bot.js' }, null, 2),
      'bot.js': `console.log('ok node bot started ' + process.version); setInterval(() => {}, 60000);`,
    };
    case 'telegram_bot_python': return {
      'bot.py': `import time\nprint('ok python bot started', flush=True)\nwhile True:\n    time.sleep(60)\n`,
    };
    case 'python': return { 'app.py': pythonApp };
    case 'fastapi': return {
      'main.py': `from fastapi import FastAPI\napp = FastAPI()\n@app.get("/")\ndef root():\n    return {"ok": True}\n`,
      'requirements.txt': 'fastapi\n',
    };
    case 'flask': return {
      'app.py': `from flask import Flask\napp = Flask(__name__)\n@app.get("/")\ndef index():\n    return "ok flask"\n`,
      'requirements.txt': 'flask\n',
    };
    case 'django': return {
      'manage.py': `#!/usr/bin/env python\nimport os, sys\nif __name__ == "__main__":\n    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")\n    from django.core.management import execute_from_command_line\n    execute_from_command_line(sys.argv)\n`,
      'requirements.txt': 'Django>=5.0,<6.0\ngunicorn\n',
      'config/__init__.py': '',
      'config/settings.py': `from pathlib import Path\nBASE_DIR = Path(__file__).resolve().parent.parent\nSECRET_KEY = "test-only-secret-key"\nDEBUG = False\nALLOWED_HOSTS = ["*"]\nINSTALLED_APPS = []\nMIDDLEWARE = []\nROOT_URLCONF = "config.urls"\nTEMPLATES = []\nWSGI_APPLICATION = "config.wsgi.application"\nDATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": BASE_DIR / "db.sqlite3"}}\nSTATIC_URL = "/static/"\nSTATIC_ROOT = BASE_DIR / "staticfiles"\nDEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"\n`,
      'config/urls.py': `from django.http import HttpResponse\nfrom django.urls import path\nurlpatterns = [path("", lambda request: HttpResponse("ok django"))]\n`,
      'config/wsgi.py': `import os\nfrom django.core.wsgi import get_wsgi_application\nos.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")\napplication = get_wsgi_application()\n`,
    };
    case 'php': return { 'public/index.php': phpApp };
    case 'laravel': return {
      'public/index.php': phpApp,
      'artisan': `<?php echo "cloud panel laravel stub\\n";`,
      'composer.json': JSON.stringify({ name: 'rt/laravel-sample', type: 'project', require: { php: '^8.2', 'monolog/monolog': '^3.0' } }, null, 2),
      'package.json': JSON.stringify({ name: 'rt-laravel-assets', private: true, scripts: { build: 'node build.js' } }, null, 2),
      'build.js': `const fs = require('fs'); fs.mkdirSync('public/build', { recursive: true }); fs.writeFileSync('public/build/manifest.json', '{"app.js":{"file":"assets/app.js"}}'); console.log('laravel vite assets built');`,
    };
    case 'go': return {
      'go.mod': 'module example.com/rtgo\n\ngo 1.22\n',
      'main.go': goApp,
    };
    default: throw new Error(`No sample for runtime ${spec.runtime}`);
  }
}

// ---- Specs -----------------------------------------------------------------

const specs = [];
const add = (runtime, version, group, port, healthPath, extra = {}) => specs.push({ runtime, version, group, port, healthPath, ...extra });

// Core defaults (first pass — one per runtime, plus static)
add('static', null, 'core', 8080, '/');
add('node', '24', 'core', 3000, '/');
add('next', '24', 'core', 3000, '/');
add('react', '24', 'core', 8080, '/');
add('vue', '24', 'core', 8080, '/');
add('python', '3.13', 'core', 8000, '/');
add('django', '3.13', 'core', 8000, '/');
add('fastapi', '3.13', 'core', 8000, '/docs');
add('flask', '3.13', 'core', 8000, '/');
add('go', '1.27', 'core', 8080, '/');
add('php', '8.5', 'core', 8080, '/');
add('laravel', '8.5', 'core', 8080, '/up');
add('telegram_bot_node', '24', 'core', 3000, '');
add('telegram_bot_python', '3.13', 'core', 8000, '');

// Full version matrices
for (const v of ['26', '24', '22', '20', '18']) {
  add('node', v, 'node', 3000, '/');
  add('next', v, 'next', 3000, '/');
  add('react', v, 'react', 8080, '/');
  add('vue', v, 'vue', 8080, '/');
}
for (const v of ['8.6', '8.5', '8.4', '8.3', '8.2', '8.1']) add('php', v, 'php', 8080, '/');
for (const v of ['8.6', '8.5', '8.4', '8.3', '8.2']) add('laravel', v, 'laravel', 8080, '/up');
for (const v of ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10']) add('python', v, 'python', 8000, '/');
for (const runtime of ['django', 'fastapi', 'flask']) {
  for (const v of ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10']) {
    add(runtime, v, runtime, 8000, runtime === 'fastapi' ? '/docs' : '/');
  }
}
for (const v of ['1.27', '1.26', '1.25', '1.24', '1.23', '1.22']) add('go', v, 'go', 8080, '/');

const wantAll = groups.includes('all');
let rawSelected = wantAll ? specs : specs.filter((s) => groups.includes(s.group));
if (filter) rawSelected = rawSelected.filter((s) => filter.test(`${s.runtime}:${s.version ?? 'none'}`));
// De-duplicate by runtime+version (core entries come first and win).
const unique = new Map();
for (const s of rawSelected) {
  const key = `${s.runtime}:${s.version ?? 'none'}`;
  if (!unique.has(key)) unique.set(key, s);
}
let selected = [...unique.values()];
if (process.env.RT_RESUME === '1') {
  const passed = new Set(previousResults.filter((r) => r.status === 'success').map((r) => r.key));
  selected = selected.filter((s) => !passed.has(`${s.runtime}:${s.version ?? 'none'}`));
}

// ---- Runner ----------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [...previousResults];

async function main() {
  if (previousResults.length > 0) console.log(`Loaded ${previousResults.length} previous result(s) from ${resultsFile}`);
  console.log(`API ${API} · ${selected.length} runtime/version builds selected (groups: ${groups.join(',')})`);
  const nodes = (await api('GET', '/api/nodes')).data;
  const node = nodes.find((n) => n.status === 'online' && !n.maintenance_mode);
  if (!node) throw new Error('No online, non-maintenance node available');
  console.log(`Using node ${node.name} (${node.id})`);

  for (const spec of selected) {
    const key = `${spec.runtime}:${spec.version ?? 'none'}`;
    const label = `${spec.runtime}${spec.version ? ' ' + spec.version : ''}`;
    const started = Date.now();
    let projectId = null;
    const result = { key, runtime: spec.runtime, version: spec.version, status: 'failed', duration: 0, error: null, logFile: null, image: null };
    process.stdout.write(`\n▶ ${label} … `);
    try {
      // Fresh heartbeat so the deployment is never rejected for a stale node.
      const hb = await api('POST', `/api/nodes/${node.id}/heartbeat`, { body: {} });
      if (!hb.reached) throw new Error('Agent heartbeat failed');

      const project = (await api('POST', '/api/projects', {
        body: {
          name: `RT ${spec.runtime} ${spec.version ?? 'static'}`,
          description: `Runtime matrix verification (${label})`,
          type: ['static', 'react', 'vue'].includes(spec.runtime) ? 'static' : 'application',
          runtime: spec.runtime,
          runtime_version: spec.version,
          deployment_method: 'zip',
          port: spec.port,
          health_path: spec.healthPath,
          health_check_grace_seconds: 90,
          cpu_limit: 1,
          memory_limit_mb: 512,
          storage_limit_mb: 512,
          node_id: node.id,
        },
      })).data;
      projectId = project.id;

      const zip = await zipFiles(sourceFiles(spec));
      const fd = new FormData();
      fd.append('source', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), 'source.zip');
      await api('POST', `/api/projects/${projectId}/source`, { formData: fd });
      const dep = (await api('POST', `/api/projects/${projectId}/deploy`, { body: {} })).data;
      process.stdout.write(`queued #${dep.number} `);

      let detail = null;
      let lastStep = '';
      const deadline = Date.now() + 30 * 60 * 1000;
      for (;;) {
        detail = (await api('GET', `/api/projects/${projectId}/deployments/${dep.id}`)).data;
        if (detail.step !== lastStep) { lastStep = detail.step; process.stdout.write(`[${detail.progress}% ${detail.step}] `); }
        if (['success', 'failed', 'cancelled'].includes(detail.status)) break;
        if (Date.now() > deadline) throw new Error('Timed out waiting for deployment');
        await sleep(2500);
      }
      result.image = detail.image_tag;
      const logs = detail.build_logs || '';
      const logFile = path.join(logDir, `${spec.runtime}-${spec.version ?? 'static'}.log`);
      await fsp.writeFile(logFile, `STATUS: ${detail.status}\nERROR: ${detail.error_message || ''}\n\n${logs}\n`);
      result.logFile = logFile;
      if (detail.status === 'success') {
        result.status = 'success';
      } else {
        result.error = detail.error_message || `Deployment ${detail.status}`;
        const tail = logs.split('\n').slice(-10).join('\n');
        throw new Error(`${result.error}\n${tail}`);
      }
    } catch (error) {
      result.status = 'failed';
      result.error = result.error || (error instanceof Error ? error.message : String(error));
      process.stdout.write(`\n   ✗ ${result.error.split('\n')[0]}`);
    } finally {
      result.duration = Math.round((Date.now() - started) / 1000);
      if (projectId) {
        try { await api('DELETE', `/api/projects/${projectId}?remove_volume=1&force=1`); } catch (e) { console.log(`\n   (cleanup warning: ${e.message})`); }
      }
    }
    const existingIndex = results.findIndex((r) => r.key === result.key);
    if (existingIndex >= 0) results[existingIndex] = result; else results.push(result);
    console.log(`\n   ${result.status === 'success' ? '✓' : '✗'} ${label} — ${result.duration}s${result.status === 'success' ? '' : ' — ' + (result.error || '').split('\n')[0]}`);
    await fsp.writeFile(resultsFile, JSON.stringify(results, null, 2));
  }

  // Summary
  console.log('\n================ RUNTIME MATRIX SUMMARY ================');
  for (const r of results) console.log(`${r.status === 'success' ? 'PASS' : 'FAIL'}  ${r.key.padEnd(18)} ${String(r.duration + 's').padStart(6)}${r.status === 'success' ? '' : '  ' + (r.error || '').split('\n')[0]}`);
  const failed = results.filter((r) => r.status !== 'success');
  console.log(`\n${results.length - failed.length}/${results.length} passed.`);
  if (failed.length) { console.log(`Failed: ${failed.map((f) => f.key).join(', ')}`); process.exitCode = 1; }
}

main().catch((error) => { console.error(error); process.exit(2); });
