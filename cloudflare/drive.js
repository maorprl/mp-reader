const drive = 'https://www.googleapis.com/drive/v3';
const upload = 'https://www.googleapis.com/upload/drive/v3/files';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/drive.file';
const folderType = 'application/vnd.google-apps.folder';
const folderName = 'הערות mp-reader';
const bookId = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

export function driveConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REDIRECT_URI);
}

async function setup(db) {
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS sync_catalog (library TEXT, book TEXT, title TEXT, size INTEGER, PRIMARY KEY(library,book))'),
    db.prepare('CREATE TABLE IF NOT EXISTS drive_book_names (library TEXT, book TEXT, title TEXT, PRIMARY KEY(library,book))'),
    db.prepare('CREATE TABLE IF NOT EXISTS drive_oauth (state TEXT PRIMARY KEY, library TEXT NOT NULL, expires INTEGER NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS drive_libraries (library TEXT PRIMARY KEY, folder TEXT NOT NULL, credential TEXT NOT NULL)'),
    db.prepare('CREATE TABLE IF NOT EXISTS drive_books (folder TEXT, book TEXT, file TEXT, exported INTEGER NOT NULL DEFAULT 0, lease TEXT, due INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(folder, book))'),
  ]);
}

async function credentialKey(env) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('mp-reader:drive:' + env.GOOGLE_CLIENT_SECRET));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(env, library, refreshToken) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: encoder.encode(library)},
    await credentialKey(env), encoder.encode(refreshToken));
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(data)));
}

async function unseal(env, library, credential) {
  const bytes = Uint8Array.from(atob(credential), char => char.charCodeAt(0));
  const data = await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: encoder.encode(library)},
    await credentialKey(env), bytes.slice(12));
  return new TextDecoder().decode(data);
}

function json(payload) {
  return {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)};
}

async function google(url, options = {}, accessToken) {
  const headers = new Headers(options.headers);
  if (accessToken) headers.set('Authorization', 'Bearer ' + accessToken);
  const response = await fetch(url, {...options, headers, signal: AbortSignal.timeout(8000)});
  if (!response.ok) {
    const error = new Error('Google request failed');
    error.status = response.status;
    throw error;
  }
  return response.json();
}

async function exchange(env, params) {
  return google(tokenEndpoint, {
    method: 'POST',
    body: new URLSearchParams({client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params}),
  });
}

function callbackPage(message, status) {
  return new Response(message, {status, headers: {'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'}});
}

export async function driveCallback(env, url) {
  if (!driveConfigured(env)) return callbackPage('Google Drive is unavailable.', 503);
  const state = url.searchParams.get('state');
  if (!state || !/^[a-f0-9-]{36}$/.test(state)) return callbackPage('Invalid connection request.', 400);
  const db = env.DB;
  await setup(db);
  const {results: [flow]} = await db.prepare('DELETE FROM drive_oauth WHERE state=? AND expires>? RETURNING library')
    .bind(state, Date.now()).all();
  if (!flow) return callbackPage('Connection link expired. Try again from MP Reader.', 400);
  const code = url.searchParams.get('code');
  if (!code) return callbackPage('החיבור בוטל. אפשר לחזור ל־MP Reader.', 400);
  try {
    const tokens = await exchange(env, {grant_type: 'authorization_code', code, redirect_uri: env.GOOGLE_REDIRECT_URI});
    if (!tokens.refresh_token || !tokens.scope?.split(' ').includes(scope)) throw new Error('Missing Drive permission');
    const previous = await connection(db, flow.library);
    let folder = previous?.folder;
    if (folder) {
      try {
        const resource = await google(drive + '/files/' + encodeURIComponent(folder) + '?fields=trashed', {}, tokens.access_token);
        if (resource.trashed) folder = null;
      } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
        folder = null;
      }
    }
    if (!folder) {
      const existing = await google(drive + '/files?' + new URLSearchParams({
        q: "trashed = false and mimeType = '" + folderType + "' and appProperties has { key='mpReaderLibrary' and value='" + flow.library + "' }",
        fields: 'files(id)', pageSize: '1',
      }), {}, tokens.access_token);
      folder = existing.files[0]?.id;
    }
    if (!folder) {
      const created = await google(drive + '/files?fields=id', {method: 'POST', ...json({
        name: folderName, mimeType: folderType, appProperties: {mpReaderLibrary: flow.library},
      })}, tokens.access_token);
      folder = created.id;
    }
    await db.prepare('INSERT INTO drive_libraries VALUES (?,?,?) ON CONFLICT(library) DO UPDATE SET folder=excluded.folder, credential=excluded.credential')
      .bind(flow.library, folder, await seal(env, flow.library, tokens.refresh_token)).run();
    return callbackPage('Google Drive מחובר. אפשר לסגור את הלשונית ולחזור ל־MP Reader.', 200);
  } catch {
    return callbackPage('החיבור ל־Google Drive נכשל. אפשר לנסות שוב מ־MP Reader.', 502);
  }
}

function connection(db, library) {
  return db.prepare('SELECT folder,credential FROM drive_libraries WHERE library=?').bind(library).first();
}

const pendingQuery = `
  SELECT h.book,h.value,h.rev,coalesce(c.title,n.title) AS title,d.exported,d.due
  FROM sync_fields h
  LEFT JOIN sync_catalog c ON c.library=h.library AND c.book=h.book
  LEFT JOIN drive_book_names n ON n.library=h.library AND n.book=h.book
  LEFT JOIN drive_books d ON d.folder=? AND d.book=h.book
  WHERE h.library=? AND h.field='highlights' AND h.rev > coalesce(d.exported,0)
`;

export async function driveRoute(env, ctx, library, path, reply) {
  if (!driveConfigured(env)) return reply({available: false});
  const db = env.DB;
  await setup(db);
  if (path === '/drive/connect') {
    const state = crypto.randomUUID();
    await db.batch([
      db.prepare('DELETE FROM drive_oauth WHERE expires<=? OR library=?').bind(Date.now(), library),
      db.prepare('INSERT INTO drive_oauth VALUES (?,?,?)').bind(state, library, Date.now() + 10 * 60 * 1000),
    ]);
    const params = new URLSearchParams({client_id: env.GOOGLE_CLIENT_ID, redirect_uri: env.GOOGLE_REDIRECT_URI,
      response_type: 'code', scope, access_type: 'offline', prompt: 'consent', state});
    return reply({url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params});
  }
  const linked = await connection(db, library);
  if (!linked) return reply({available: true, connected: false});
  const {count} = await db.prepare('SELECT count(*) AS count FROM (' + pendingQuery + ')').bind(linked.folder, library).first();
  if (count) ctx.waitUntil(syncDrive(env, library).catch(report));
  return reply({available: true, connected: true, pending: count,
    folderUrl: 'https://drive.google.com/drive/folders/' + encodeURIComponent(linked.folder)});
}

function report(error) {
  console.error('Drive sync failed', error.status ?? error.name);
}

function writeBody(metadata, document) {
  const boundary = 'mp-reader-' + crypto.randomUUID();
  return {
    headers: {'Content-Type': 'multipart/related; boundary=' + boundary},
    body: '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(document, null, 2) + '\r\n--' + boundary + '--',
  };
}

async function exportBook(db, linked, row, accessToken) {
  if (!bookId.test(row.book)) return;
  const lease = crypto.randomUUID();
  const now = Date.now();
  const claim = await db.prepare(`
    INSERT INTO drive_books(folder,book,lease,due) VALUES (?,?,?,?)
    ON CONFLICT(folder,book) DO UPDATE SET lease=excluded.lease,due=excluded.due
    WHERE drive_books.exported < ? AND drive_books.due <= ?
    RETURNING file
  `).bind(linked.folder, row.book, lease, now + 90000, row.rev, now).first();
  if (!claim) return;
  const update = sql => db.prepare('UPDATE drive_books SET ' + sql + ' WHERE folder=? AND book=? AND lease=?');
  let file = claim.file;
  try {
    const notes = JSON.parse(row.value).filter(entry => entry.note || entry.noteVersions?.length)
      .map(({cfi, additionalRanges, text, note, noteVersions}) => ({cfi, additionalRanges, text, note, noteVersions}));
    if (file || notes.length) {
      if (!file) {
        const {ids: [id]} = await google(drive + '/files/generateIds?count=1', {}, accessToken);
        file = id;
        await update('file=?').bind(file, linked.folder, row.book, lease).run();
      }
      const title = row.title || row.book;
      const document = {version: 1, bookId: row.book, title, notes};
      try {
        await google(upload + '/' + encodeURIComponent(file) + '?uploadType=multipart',
          {method: 'PATCH', ...writeBody({}, document)}, accessToken);
      } catch (error) {
        if (error.status !== 404) throw error;
        await google(upload + '?uploadType=multipart', {method: 'POST', ...writeBody({
          id: file, name: title + ' — הערות.json', mimeType: 'application/json', parents: [linked.folder],
        }, document)}, accessToken);
      }
    }
    await update('exported=?,lease=NULL,due=0').bind(row.rev, linked.folder, row.book, lease).run();
  } catch (error) {
    await update('lease=NULL,due=?').bind(Date.now() + 60000, linked.folder, row.book, lease).run();
    report(error);
  }
}

export async function syncDrive(env, library, book, title) {
  if (!driveConfigured(env)) return;
  const db = env.DB;
  await setup(db);
  if (book && typeof title === 'string' && title.trim()) {
    await db.prepare('INSERT OR IGNORE INTO drive_book_names VALUES (?,?,?)').bind(library, book, title.slice(0, 300)).run();
  }
  const linked = await connection(db, library);
  if (!linked) return;
  const {results} = await db.prepare(pendingQuery + ' AND coalesce(d.due,0)<=?' +
    (book ? ' AND h.book=?' : '') + ' ORDER BY coalesce(d.due,0) LIMIT 8')
    .bind(linked.folder, library, Date.now(), ...(book ? [book] : [])).all();
  if (!results.length) return;
  const {access_token: accessToken} = await exchange(env, {
    grant_type: 'refresh_token', refresh_token: await unseal(env, library, linked.credential),
  });
  await Promise.all(results.map(row => exportBook(db, linked, row, accessToken)));
}

export async function scheduledDrive(env) {
  if (!driveConfigured(env)) return;
  await setup(env.DB);
  const {results} = await env.DB.prepare('SELECT library FROM drive_libraries').all();
  await Promise.all(results.map(({library}) => syncDrive(env, library).catch(report)));
}
