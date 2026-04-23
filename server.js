const express = require('express');
const session = require('express-session');
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// ── ENV VARIABLES (nastavíš v Railway dashboard) ──────────────────────────────
const DISCORD_CLIENT_ID     = process.env.DISCORD_CLIENT_ID;
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET;
const DISCORD_REDIRECT_URI  = process.env.DISCORD_REDIRECT_URI; // např. https://tvuj-app.railway.app/auth/callback
const SESSION_SECRET        = process.env.SESSION_SECRET || 'fib-super-secret-change-this';
// ─────────────────────────────────────────────────────────────────────────────

// Simple JSON file database (stačí pro RP server, bez nutnosti DB)
const DB_PATH = path.join(__dirname, 'data');
if (!fs.existsSync(DB_PATH)) fs.mkdirSync(DB_PATH);

function readDB(name) {
  const file = path.join(DB_PATH, name + '.json');
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeDB(name, data) {
  fs.writeFileSync(path.join(DB_PATH, name + '.json'), JSON.stringify(data, null, 2));
}

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, 'public')));

// ── AUTH MIDDLEWARE ───────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Nepřihlášen' });
  next();
}

// ── DISCORD OAUTH ─────────────────────────────────────────────────────────────

// 1) Přesměruj uživatele na Discord
app.get('/auth/discord', (req, res) => {
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: DISCORD_REDIRECT_URI,
    response_type: 'code',
    scope: 'identify',
  });
  res.redirect(`https://discord.com/api/oauth2/authorize?${params}`);
});

// 2) Discord přesměruje zpět sem s ?code=...
app.get('/auth/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.redirect('/?error=no_code');

  try {
    // Vyměň code za access_token
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: DISCORD_REDIRECT_URI,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) throw new Error('No access token');

    // Získej info o uživateli
    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const user = await userRes.json();

    // Ulož do session
    req.session.user = {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      avatar: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
        : `https://cdn.discordapp.com/embed/avatars/${parseInt(user.discriminator || '0') % 5}.png`,
      tag: user.discriminator && user.discriminator !== '0'
        ? `${user.username}#${user.discriminator}`
        : user.username,
    };

    res.redirect('/');
  } catch (err) {
    console.error('OAuth error:', err);
    res.redirect('/?error=oauth_failed');
  }
});

// 3) Odhlášení
app.get('/auth/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// 4) Kdo jsem? (frontend si ptá při loadu)
app.get('/api/me', (req, res) => {
  if (!req.session.user) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, user: req.session.user });
});

// ── STÍŽNOSTI ────────────────────────────────────────────────────────────────
app.post('/api/complaints', requireAuth, (req, res) => {
  const complaints = readDB('complaints');
  const complaint = {
    id: 'FIB-C-' + Date.now().toString(36).toUpperCase(),
    submittedBy: req.session.user.id,
    submittedAt: new Date().toISOString(),
    ...req.body,
  };
  complaints.push(complaint);
  writeDB('complaints', complaints);
  res.json({ success: true, id: complaint.id });
});

// ── PŘIHLÁŠKY ────────────────────────────────────────────────────────────────
app.post('/api/applications', requireAuth, (req, res) => {
  const apps = readDB('applications');
  // Jeden user = jedna přihláška
  const existing = apps.find(a => a.discordId === req.session.user.id && a.status !== 'rejected');
  if (existing) return res.json({ success: false, error: 'Již máte podanou přihlášku.', existing });

  const app_entry = {
    id: 'FIB-A-' + Date.now().toString(36).toUpperCase(),
    discordId: req.session.user.id,
    discordTag: req.session.user.tag,
    status: 'pending',
    submittedAt: new Date().toISOString(),
    ...req.body,
  };
  apps.push(app_entry);
  writeDB('applications', apps);
  res.json({ success: true, id: app_entry.id });
});

app.get('/api/applications/me', requireAuth, (req, res) => {
  const apps = readDB('applications');
  const myApp = apps.filter(a => a.discordId === req.session.user.id).pop();
  res.json({ application: myApp || null });
});

// Admin: změn status přihlášky (pouze pro admin Discord ID)
app.patch('/api/applications/:id', requireAuth, (req, res) => {
  const ADMIN_IDS = (process.env.ADMIN_DISCORD_IDS || '').split(',').map(s => s.trim());
  if (!ADMIN_IDS.includes(req.session.user.id)) return res.status(403).json({ error: 'Nemáš oprávnění' });

  const apps = readDB('applications');
  const idx = apps.findIndex(a => a.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Nenalezeno' });

  apps[idx].status = req.body.status;
  apps[idx].adminNote = req.body.note || '';
  writeDB('applications', apps);
  res.json({ success: true });
});

// ── WANTED DATABASE ───────────────────────────────────────────────────────────
app.get('/api/wanted', requireAuth, (req, res) => {
  const wanted = readDB('wanted');
  res.json(wanted);
});

app.post('/api/wanted', requireAuth, (req, res) => {
  const ADMIN_IDS = (process.env.ADMIN_DISCORD_IDS || '').split(',').map(s => s.trim());
  if (!ADMIN_IDS.includes(req.session.user.id)) return res.status(403).json({ error: 'Nemáš oprávnění' });

  const wanted = readDB('wanted');
  const entry = {
    id: Date.now(),
    addedBy: req.session.user.id,
    addedAt: new Date().toISOString(),
    ...req.body,
  };
  wanted.push(entry);
  writeDB('wanted', wanted);
  res.json({ success: true, entry });
});

app.delete('/api/wanted/:id', requireAuth, (req, res) => {
  const ADMIN_IDS = (process.env.ADMIN_DISCORD_IDS || '').split(',').map(s => s.trim());
  if (!ADMIN_IDS.includes(req.session.user.id)) return res.status(403).json({ error: 'Nemáš oprávnění' });

  let wanted = readDB('wanted');
  wanted = wanted.filter(w => String(w.id) !== req.params.id);
  writeDB('wanted', wanted);
  res.json({ success: true });
});

// ── FALLBACK → index.html ─────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => console.log(`FIB server běží na portu ${PORT}`));
