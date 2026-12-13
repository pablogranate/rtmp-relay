const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const TARGET_FILE = path.join(__dirname, 'frontdoor-target.json');
const DASH_USER = process.env.DASH_USER || 'admin';
const DASH_PASS = process.env.FRONTDOOR_DASH_PASS;
const LISTEN_PORT = Number(process.env.FRONTDOOR_PORT || 80);
const LISTEN_HOST = process.env.FRONTDOOR_BIND || '0.0.0.0';
const DASH_PORT = Number(process.env.FRONTDOOR_DASH_PORT || 8089);
// IP/puerto que ven los streamers desde afuera — puede no ser LISTEN_HOST/PORT
// si hay un redirect NAT delante (ej: puerto 80 público -> puerto interno real)
const PUBLIC_HOST = process.env.FRONTDOOR_PUBLIC_HOST || LISTEN_HOST;
const PUBLIC_PORT = Number(process.env.FRONTDOOR_PUBLIC_PORT || LISTEN_PORT);

if (!DASH_PASS) {
  console.error('Falta env var: FRONTDOOR_DASH_PASS es obligatoria.');
  process.exit(1);
}

if (!fs.existsSync(TARGET_FILE)) {
  fs.writeFileSync(TARGET_FILE, JSON.stringify({ host: '', port: 1935 }, null, 2));
}
function loadTarget() {
  return JSON.parse(fs.readFileSync(TARGET_FILE, 'utf8'));
}
function saveTarget(t) {
  fs.writeFileSync(TARGET_FILE, JSON.stringify(t, null, 2));
}
function safeEqual(a, b) {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

// --- TCP passthrough: reenvía bytes tal cual al backend configurado ---
// ponytail: forward ciego, no entiende RTMP. Si el backend cambia de IP, el
// próximo connect ya va al nuevo destino, sin reiniciar nada.
// Solo se guardan (en disco) las conexiones que mandaron al menos el handshake RTMP
// (C0+C1 = 1537 bytes). Lo demás son scanners de internet: solo se cuentan.
const HISTORY_FILE = path.join(__dirname, 'frontdoor-history.json');
const MIN_RTMP_BYTES = 1537;
const active = new Set();
let noise = 0;
let sessions = [];
try { sessions = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8')); } catch (_) {}
function endConn(entry) {
  active.delete(entry);
  entry.end = new Date().toISOString();
  if (entry.bytes < MIN_RTMP_BYTES || !entry.rtmp) { noise++; return; }
  sessions.unshift(entry);
  if (sessions.length > 100) sessions.length = 100; // ponytail: últimos 100, sin rotación
  fs.writeFile(HISTORY_FILE, JSON.stringify(sessions), () => {});
  const secs = Math.round((Date.parse(entry.end) - Date.parse(entry.time)) / 1000);
  if (secs >= MIN_ALERT_SECS) {
    sendAlert(`⚠️ Frontdoor: terminó la transmisión de ${entry.from} (${Math.round(secs / 60)} min, ${entry.status}) → ${entry.to}`);
  }
}

// --- Alerta por email (SMTP) cuando termina una transmisión real larga ---
// No distingue corte de cierre a propósito: si Pablo la cerró, el aviso es ruido de 1 mensaje.
// Sin SMTP_HOST / ALERT_EMAIL_TO en el env no hace nada. (CallMeBot se descartó: sin cupo.)
const SMTP_HOST = process.env.SMTP_HOST;
const ALERT_TO = process.env.ALERT_EMAIL_TO;
const MIN_ALERT_SECS = Number(process.env.ALERT_MIN_SECS || 120); // sesiones más cortas son pruebas o reintentos, no avisan
const ALERT_COOLDOWN_MS = 60000;
const ALERT_MAX_PER_DAY = 20; // tope: nunca mandar mensajes sin límite
let lastAlert = 0;
let alertsToday = { day: '', n: 0 };
function sendAlert(text) {
  if (!SMTP_HOST || !ALERT_TO) return;
  const day = new Date().toISOString().slice(0, 10);
  if (alertsToday.day !== day) alertsToday = { day, n: 0 };
  if (Date.now() - lastAlert < ALERT_COOLDOWN_MS || alertsToday.n >= ALERT_MAX_PER_DAY) return;
  lastAlert = Date.now();
  alertsToday.n++;
  const user = process.env.SMTP_USER;
  require('nodemailer').createTransport({
    host: SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: false,
    auth: user ? { user, pass: process.env.SMTP_PASS } : undefined,
  }).sendMail({ from: user || 'frontdoor@localhost', to: ALERT_TO, subject: 'Frontdoor: terminó una transmisión', text })
    .catch((e) => console.error('alerta email falló:', e.message));
}

// --- Chequeo de salud del destino: conecta al host:puerto cada 30s y guarda si responde ---
const health = { ok: null, checked: null, target: '' };
function checkHealth() {
  const t = loadTarget();
  if (!t.host) { health.ok = null; health.checked = null; health.target = ''; return; }
  const key = `${t.host}:${t.port}`;
  const done = (ok) => { health.ok = ok; health.checked = new Date().toISOString(); health.target = key; };
  const s = net.connect({ host: t.host, port: t.port, timeout: 5000 });
  s.on('connect', () => { done(true); s.destroy(); });
  s.on('timeout', () => { done(false); s.destroy(); });
  s.on('error', () => { done(false); s.destroy(); });
}
setInterval(checkHealth, 30000);
checkHealth();

const server = net.createServer((client) => {
  const target = loadTarget();
  const entry = {
    time: new Date().toISOString(),
    from: client.remoteAddress,
    to: target.host ? `${target.host}:${target.port}` : '(sin destino configurado)',
    bytes: 0,
    status: 'conectando',
  };
  active.add(entry);

  if (!target.host) {
    entry.status = 'error: no hay destino configurado';
    client.destroy();
    endConn(entry);
    return;
  }

  const upstream = net.connect(target.port, target.host, () => {
    entry.status = 'conectado';
  });

  client.pipe(upstream);
  upstream.pipe(client);

  client.on('data', (chunk) => {
    if (entry.bytes === 0) entry.rtmp = chunk[0] === 0x03; // C0 = versión RTMP 3; HTTP/TLS/basura no empiezan así
    entry.bytes += chunk.length;
  });

  let done = false;
  const closeBoth = (status) => {
    if (done) return;
    done = true;
    if (status) entry.status = status;
    else if (entry.status === 'conectando') entry.status = 'cerrado antes de conectar';
    else if (entry.status === 'conectado') entry.status = 'terminó';
    client.destroy();
    upstream.destroy();
    endConn(entry);
  };
  client.on('error', () => closeBoth('error: cliente'));
  upstream.on('error', () => closeBoth(`error: no llega a ${target.host}:${target.port}`));
  client.on('close', () => closeBoth());
  upstream.on('close', () => closeBoth());
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`Frontdoor escuchando en ${LISTEN_HOST}:${LISTEN_PORT}`);
});

// --- Dashboard ---
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  const auth = req.headers.authorization || '';
  const [scheme, encoded] = auth.split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, pass] = Buffer.from(encoded, 'base64').toString().split(':');
    if (user === DASH_USER && pass && safeEqual(pass, DASH_PASS)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="rtmp-frontdoor"');
  res.status(401).send('Auth requerida');
});

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><title>RTMP Frontdoor</title>
<style>
body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem}
table{width:100%;border-collapse:collapse;margin-top:1rem;font-size:.85em}
td,th{padding:.4rem;border-bottom:1px solid #ddd;text-align:left}
form.target{display:grid;grid-template-columns:2fr 1fr auto;gap:.5rem;margin-top:1rem}
input{width:100%;box-sizing:border-box}
code{background:#f0f0f0;padding:.1rem .3rem}
</style></head>
<body>
<h1>RTMP Frontdoor</h1>
<p>Cómo cargarlo en OBS / vMix (van en <b>dos campos separados</b>, no todo junto):</p>
<table style="margin-bottom:1rem">
<tr><td><b>Server</b></td><td><code>rtmp://${PUBLIC_HOST}${PUBLIC_PORT === 1935 || PUBLIC_PORT === 80 ? '' : ':' + PUBLIC_PORT}/&lt;app&gt;</code></td></tr>
<tr><td><b>Stream Key</b></td><td><code>&lt;key&gt;</code></td></tr>
</table>
<p style="color:#555;font-size:.9em">&lt;app&gt; y &lt;key&gt; son los que te haya dado la plataforma para ese partido (ej: <code>src</code> y <code>live</code>). No van pegados en una sola URL — si los juntás en el campo Server, la key real no llega y del otro lado no se ve la señal.</p>
<p>Destino actual (a donde se reenvía):</p>
<form class="target" id="targetForm">
  <input type="text" id="host" placeholder="IP del servidor real (ej: 54.232.6.26)" required>
  <input type="number" id="port" placeholder="1935" value="1935" required>
  <button type="submit">Guardar</button>
</form>
<p id="health" style="margin:.5rem 0 0"></p>
<h3 id="live"></h3>
<h3>Historial de transmisiones</h3>
<table id="tbl"><thead><tr><th>Inicio</th><th>Duración</th><th>Desde</th><th>Hacia</th><th>Bytes</th><th>Resultado</th></tr></thead><tbody></tbody></table>
<p id="noise" style="color:#888;font-size:.85em"></p>
<script>
async function loadTarget() {
  const t = await fetch('/api/target').then(r => r.json());
  document.getElementById('host').value = t.host;
  document.getElementById('port').value = t.port;
}
async function loadLog() {
  const { active, sessions, noise, health } = await fetch('/api/log').then(r => r.json());
  const ago = health.checked ? Math.round((Date.now() - new Date(health.checked)) / 1000) : 0;
  document.getElementById('health').textContent = health.ok === null
    ? '⚪ Destino: sin configurar'
    : (health.ok ? '🟢 Destino responde: ' : '🔴 Destino NO responde: ') + health.target + ' (chequeado hace ' + ago + ' s)';
  const dur = (e) => { const s = Math.round(((e.end ? new Date(e.end) : Date.now()) - new Date(e.time)) / 1000); return s >= 60 ? Math.floor(s / 60) + ' min ' + (s % 60) + ' s' : s + ' s'; };
  const real = active.filter(e => e.rtmp && e.bytes >= 1537);
  document.getElementById('live').textContent = real.length
    ? '🟢 Conectado ahora: ' + real.map(e => e.from + ' (' + dur(e) + ')').join(', ')
    : '⚪ Sin transmisión activa';
  document.querySelector('#tbl tbody').innerHTML = sessions.map(e => \`
    <tr>
      <td>\${new Date(e.time).toLocaleString()}</td>
      <td>\${dur(e)}</td>
      <td>\${e.from}</td>
      <td>\${e.to}</td>
      <td>\${e.bytes}</td>
      <td>\${e.status}</td>
    </tr>\`).join('') || '<tr><td colspan="6">Todavía no hubo transmisiones</td></tr>';
  document.getElementById('noise').textContent = noise + (noise === 1 ? ' intento de scanner oculto' : ' intentos de scanners ocultos') + ' desde el último reinicio';
}
document.getElementById('targetForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const host = document.getElementById('host').value;
  const port = Number(document.getElementById('port').value);
  await fetch('/api/target', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ host, port }) });
  alert('Destino actualizado');
});
loadTarget();
loadLog();
setInterval(loadLog, 5000);
</script>
</body></html>`);
});

app.get('/api/target', (req, res) => res.json(loadTarget()));
app.post('/api/target', (req, res) => {
  const { host, port } = req.body;
  if (!host || !port) return res.status(400).json({ error: 'host y port requeridos' });
  saveTarget({ host, port: Number(port) });
  checkHealth();
  res.json({ ok: true });
});
app.get('/api/log', (req, res) => res.json({ active: [...active], sessions, noise, health }));

app.listen(DASH_PORT, () => console.log(`Dashboard en :${DASH_PORT}`));
