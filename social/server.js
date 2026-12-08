// Minimal social network server — Node built-ins only.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'data.json');
const PUBLIC = path.join(__dirname, 'public');

let db = { users: [], posts: [], sessions: {} };
if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFileSync(DB_FILE, JSON.stringify(db)), 100);
}
const id = () => crypto.randomBytes(6).toString('hex');

function hash(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function verify(pw, stored) {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(hash(pw, salt).split(':')[1], 'hex');
  return crypto.timingSafeEqual(a, Buffer.from(h, 'hex'));
}

const publicUser = (u, me) => ({
  id: u.id, username: u.username, name: u.name, bio: u.bio || '',
  followers: db.users.filter(x => x.following.includes(u.id)).length,
  following: u.following.length,
  isFollowing: me ? me.following.includes(u.id) : false,
});
const publicPost = (p, me) => {
  const a = db.users.find(u => u.id === p.userId);
  return {
    id: p.id, text: p.text, createdAt: p.createdAt,
    author: { id: a.id, username: a.username, name: a.name },
    likes: p.likes.length, liked: me ? p.likes.includes(me.id) : false,
    comments: p.comments.map(c => {
      const cu = db.users.find(u => u.id === c.userId);
      return { id: c.id, text: c.text, createdAt: c.createdAt, author: { username: cu.username, name: cu.name } };
    }),
  };
};

const rate = new Map(); // ip -> [timestamps]
function limited(ip) {
  const now = Date.now();
  const arr = (rate.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); rate.set(ip, arr);
  return arr.length > 120;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 20000) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { reject(new Error('bad json')); } });
  });
}
const send = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};
class HttpError extends Error { constructor(c, m) { super(m); this.code = c; } }

const routes = [];
const route = (method, pattern, fn) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

const clean = (s, max) => String(s ?? '').trim().slice(0, max);
const needAuth = me => { if (!me) throw new HttpError(401, 'יש להתחבר'); };

route('POST', '/api/register', async ({ body }) => {
  const username = clean(body.username, 20).toLowerCase();
  const name = clean(body.name, 40) || username;
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new HttpError(400, 'שם משתמש: 3-20 תווים באנגלית, ספרות או _');
  if (String(body.password || '').length < 6) throw new HttpError(400, 'הסיסמה חייבת להכיל לפחות 6 תווים');
  if (db.users.some(u => u.username === username)) throw new HttpError(409, 'שם המשתמש תפוס');
  const u = { id: id(), username, name, bio: '', pass: hash(body.password), following: [] };
  db.users.push(u);
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id; save();
  return { token, user: publicUser(u, u) };
});

route('POST', '/api/login', async ({ body }) => {
  const u = db.users.find(x => x.username === clean(body.username, 20).toLowerCase());
  if (!u || !verify(String(body.password || ''), u.pass)) throw new HttpError(401, 'שם משתמש או סיסמה שגויים');
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id; save();
  return { token, user: publicUser(u, u) };
});

route('POST', '/api/logout', async ({ token }) => { delete db.sessions[token]; save(); return {}; });
route('GET', '/api/me', async ({ me }) => { needAuth(me); return publicUser(me, me); });
route('PUT', '/api/me', async ({ me, body }) => {
  needAuth(me);
  me.name = clean(body.name, 40) || me.name;
  me.bio = clean(body.bio, 160); save();
  return publicUser(me, me);
});

route('GET', '/api/feed', async ({ me, query }) => {
  needAuth(me);
  const scope = query.get('scope');
  let posts = db.posts;
  if (scope !== 'all') posts = posts.filter(p => p.userId === me.id || me.following.includes(p.userId));
  return posts.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(p => publicPost(p, me));
});

route('POST', '/api/posts', async ({ me, body }) => {
  needAuth(me);
  const text = clean(body.text, 500);
  if (!text) throw new HttpError(400, 'הפוסט ריק');
  const p = { id: id(), userId: me.id, text, createdAt: Date.now(), likes: [], comments: [] };
  db.posts.push(p); save();
  return publicPost(p, me);
});

route('DELETE', '/api/posts/:pid', async ({ me, params }) => {
  needAuth(me);
  const i = db.posts.findIndex(p => p.id === params.pid);
  if (i < 0) throw new HttpError(404, 'לא נמצא');
  if (db.posts[i].userId !== me.id) throw new HttpError(403, 'אין הרשאה');
  db.posts.splice(i, 1); save(); return {};
});

route('POST', '/api/posts/:pid/like', async ({ me, params }) => {
  needAuth(me);
  const p = db.posts.find(x => x.id === params.pid);
  if (!p) throw new HttpError(404, 'לא נמצא');
  const i = p.likes.indexOf(me.id);
  if (i >= 0) p.likes.splice(i, 1); else p.likes.push(me.id);
  save(); return publicPost(p, me);
});

route('POST', '/api/posts/:pid/comments', async ({ me, params, body }) => {
  needAuth(me);
  const p = db.posts.find(x => x.id === params.pid);
  if (!p) throw new HttpError(404, 'לא נמצא');
  const text = clean(body.text, 300);
  if (!text) throw new HttpError(400, 'תגובה ריקה');
  p.comments.push({ id: id(), userId: me.id, text, createdAt: Date.now() });
  save(); return publicPost(p, me);
});

route('GET', '/api/users', async ({ me, query }) => {
  needAuth(me);
  const q = clean(query.get('q'), 40).toLowerCase();
  return db.users
    .filter(u => u.id !== me.id && (!q || u.username.includes(q) || u.name.toLowerCase().includes(q)))
    .slice(0, 30).map(u => publicUser(u, me));
});

route('GET', '/api/users/:username', async ({ me, params }) => {
  needAuth(me);
  const u = db.users.find(x => x.username === params.username);
  if (!u) throw new HttpError(404, 'משתמש לא נמצא');
  const posts = db.posts.filter(p => p.userId === u.id).sort((a, b) => b.createdAt - a.createdAt).map(p => publicPost(p, me));
  return { user: publicUser(u, me), posts };
});

route('POST', '/api/users/:username/follow', async ({ me, params }) => {
  needAuth(me);
  const u = db.users.find(x => x.username === params.username);
  if (!u) throw new HttpError(404, 'משתמש לא נמצא');
  if (u.id === me.id) throw new HttpError(400, 'אי אפשר לעקוב אחרי עצמך');
  const i = me.following.indexOf(u.id);
  if (i >= 0) me.following.splice(i, 1); else me.following.push(u.id);
  save(); return publicUser(u, me);
});

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) {
      let f = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
      if (!f.startsWith(PUBLIC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUBLIC, 'index.html');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
      return fs.createReadStream(f).pipe(res);
    }
    if (limited(req.socket.remoteAddress)) throw new HttpError(429, 'יותר מדי בקשות');
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    const me = db.users.find(u => u.id === db.sessions[token]);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};
      return send(res, 200, await r.fn({ me, token, body, params: m.groups || {}, query: url.searchParams }));
    }
    throw new HttpError(404, 'לא נמצא');
  } catch (e) {
    send(res, e.code || 400, { error: e.code ? e.message : 'בקשה לא תקינה' });
  }
}).listen(PORT, () => console.log(`Social network running on http://localhost:${PORT}`));
