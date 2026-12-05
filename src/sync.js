import {mergeHighlights} from '../shared/merge-highlights.js';

const endpoint = 'https://lucky-unit-12e9.maorperlov.workers.dev';
const tokenKey = 'mp-reader-sync-token';
const scopeKey = 'mp-reader-local-library';
const initialToken = localStorage.getItem(tokenKey);
if (initialToken && !localStorage.getItem(scopeKey)) {
  localStorage.setItem(scopeKey, 'legacy');
}

export function localLibrary() {
  return isPaired() ? localStorage.getItem(scopeKey) : null;
}

const fields = ['location', 'bookmarks', 'highlights'];
const pending = new Map();

async function call(path, payload, token = localStorage.getItem(tokenKey)) {
  const response = await fetch(endpoint + path, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', ...(token ? {Authorization: 'Bearer ' + token} : {})},
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Sync failed (' + response.status + ')');
  return response.json();
}

async function identify(book) {
  if (book.syncHash) return book.syncHash;
  const hash = await crypto.subtle.digest('SHA-256', await book.file.arrayBuffer());
  book.syncHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return book.syncHash;
}

export async function syncBook(book, persist, canApply = () => true) {
  if (book.localLibrary && book.localLibrary !== localLibrary()) return;
  const token = localStorage.getItem(tokenKey);
  if (!token || book.type !== 'epub') return;
  const hash = await identify(book);
  const key = 'mp-reader-sync:' + token + ':' + hash;
  const earlier = pending.get(key) ?? Promise.resolve();
  const next = earlier.catch(() => {}).then(async () => {
    if (localStorage.getItem(tokenKey) !== token) return;
    const baseline = JSON.parse(localStorage.getItem(key) || '{}');
    const snapshot = structuredClone(Object.fromEntries(fields.map(field => [field, book[field] ?? (field === 'location' ? null : [])])));
    const changes = {};
    for (const field of fields) {
      const value = snapshot[field];
      if (baseline[field] ? JSON.stringify(value) !== JSON.stringify(baseline[field].value) :
          (Array.isArray(value) ? value.length : value != null)) {
        changes[field] = {value, base: baseline[field]?.rev ?? 0};
      }
    }
    const {fields: remote, highlightsWritten} = await call('/book', {book: hash, title: book.title, changes}, token);
    let highlightBase = baseline.highlights?.value ?? [];
    let highlightChange = changes.highlights;
    let written = highlightsWritten;
    for (let attempt = 0; highlightChange && written === false && attempt < 4; attempt++) {
      if (localStorage.getItem(tokenKey) !== token) return;
      const latest = remote.highlights;
      if (!latest) break;
      const merged = mergeHighlights(highlightBase, highlightChange.value, latest.value);
      if (JSON.stringify(merged) === JSON.stringify(latest.value)) break;
      highlightBase = latest.value;
      highlightChange = {value: merged, base: latest.rev};
      const retry = await call('/book', {book: hash, title: book.title, changes: {highlights: highlightChange}}, token);
      remote.highlights = retry.fields.highlights;
      written = retry.highlightsWritten;
    }
    // Keep local edits pending if concurrent writes exhausted the retries.
    if (highlightChange && written === false && remote.highlights &&
        JSON.stringify(mergeHighlights(highlightBase, highlightChange.value, remote.highlights.value)) !==
        JSON.stringify(remote.highlights.value)) delete remote.highlights;
    if (localStorage.getItem(tokenKey) !== token) return;
    const apply = Boolean(persist && canApply());
    let changed = false;
    for (const field of fields) {
      if (!remote[field]) continue;
      const current = book[field] ?? (field === 'location' ? null : []);
      if (JSON.stringify(current) !== JSON.stringify(snapshot[field])) continue;
      if (JSON.stringify(snapshot[field]) === JSON.stringify(remote[field].value)) continue;
      if (!apply) continue;
      if (Array.isArray(book[field])) book[field].splice(0, book[field].length, ...remote[field].value);
      else book[field] = remote[field].value;
      changed = true;
    }
    if (changed) await persist(book);
    const acknowledged = Object.fromEntries(fields.flatMap(field => {
      if (!remote[field]) return [];
      if ((apply && JSON.stringify(book[field] ?? (field === 'location' ? null : [])) === JSON.stringify(remote[field].value)) || JSON.stringify(snapshot[field]) === JSON.stringify(remote[field].value)) return [[field, remote[field]]];
      return baseline[field] ? [[field, baseline[field]]] : [];
    }));
    localStorage.setItem(key, JSON.stringify(acknowledged));
  });
  pending.set(key, next);
  try {
    await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}

export function hasPendingNotes(book) {
  const token = localStorage.getItem(tokenKey);
  if (!token || book.type !== 'epub') return false;
  const baseline = book.syncHash && JSON.parse(
    localStorage.getItem('mp-reader-sync:' + token + ':' + book.syncHash) || '{}',
  ).highlights;
  return baseline
    ? JSON.stringify(book.highlights ?? []) !== JSON.stringify(baseline.value)
    : Boolean(book.highlights?.some(entry => entry.note || entry.noteVersions?.length));
}

export function showPairingScreen(root, onConnectionChange) {
  root.innerHTML = `<main class="library pairing-screen">
    <h1>mp-reader</h1>
    <h2>כניסה לספרייה</h2>
    <form>
      <label>קוד כניסה קבוע <input type="password" name="code" dir="ltr" autocomplete="current-password" required></label>
      <button>כניסה</button>
    </form>
    <p role="status"></p>
  </main>`;
  const form = root.querySelector('form');
  const status = root.querySelector('[role=status]');
  const submit = form.querySelector('button');
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled || isPaired()) return;
    const code = form.elements.code.value.trim().replaceAll('-', '').toLowerCase();
    submit.disabled = true;
    status.textContent = 'מתחבר…';
    try {
      const {token} = await call('/recover', {code});
      form.reset();
      localStorage.setItem(scopeKey, crypto.randomUUID());
      localStorage.setItem(tokenKey, token);
      await onConnectionChange();
    } catch {
      status.textContent = 'הכניסה נכשלה. בדוק את קוד הכניסה ואת החיבור לאינטרנט.';
    } finally {
      submit.disabled = false;
    }
  };
}

export function setupSync(button, onConnectionChange) {
  button.textContent = 'מחובר לספרייה · סנכרון מכשירים';
  button.onclick = () => {
    const panel = document.createElement('dialog');
    panel.dir = 'rtl';
    panel.innerHTML = `<h2>סנכרון מכשירים</h2>
      <section aria-label="Google Drive">
        <p data-drive-status role="status"></p>
        <button type="button" data-drive-connect hidden>חבר Google Drive</button>
        <a data-drive-link rel="noopener noreferrer" hidden>פתח את תיקיית ההערות</a>
      </section>
      <button type="button" data-disconnect>נתק מכשיר</button>
      <button type="button" data-close>סגור</button>`;
    document.body.append(panel);
    const disconnect = panel.querySelector('[data-disconnect]');
    disconnect.onclick = () => {
      if (!window.confirm('לנתק את המכשיר? לכניסה מחדש צריך את קוד הכניסה הקבוע.')) return;
      localStorage.removeItem(tokenKey);
      localStorage.removeItem(scopeKey);
      panel.close();
      onConnectionChange().catch(console.error);
    };
    panel.querySelector('[data-close]').onclick = () => panel.close();
    const driveStatus = panel.querySelector('[data-drive-status]');
    const connect = panel.querySelector('[data-drive-connect]');
    const link = panel.querySelector('[data-drive-link]');
    let busy = false;
    async function updateDriveStatus() {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const result = await call('/drive/status');
        connect.hidden = !result.available;
        connect.textContent = result.connected ? 'חבר מחדש את Google Drive' : 'חבר Google Drive';
        link.hidden = !result.connected;
        if (result.connected) link.href = result.folderUrl;
        driveStatus.textContent = !result.available ? 'חיבור ל־Google Drive עדיין אינו זמין בשרת.' :
          !result.connected ? 'Google Drive אינו מחובר.' :
          result.pending ? 'Google Drive מחובר. יש ספרים שממתינים לסנכרון הערות.' :
          'Google Drive מחובר. ההערות מסונכרנות.';
      } catch {
        driveStatus.textContent = 'מצב הסנכרון ל־Google Drive אינו זמין כרגע.';
      } finally {
        busy = false;
      }
    }
    connect.onclick = async () => {
      connect.disabled = true;
      try {
        const {url} = await call('/drive/connect');
        if (!url) throw new Error('Drive unavailable');
        const authorization = document.createElement('a');
        authorization.href = url;
        authorization.textContent = 'המשך לחיבור בחשבון Google';
        authorization.rel = 'noopener noreferrer';
        if (location.hostname !== 'reader.mpreader.invalid') authorization.target = '_blank';
        panel.querySelector('[data-drive-authorization]')?.remove();
        authorization.dataset.driveAuthorization = '';
        connect.after(authorization);
        authorization.focus();
      } catch {
        driveStatus.textContent = 'לא ניתן להתחיל את החיבור ל־Google Drive כרגע.';
      } finally {
        connect.disabled = false;
      }
    };
    if (location.hostname !== 'reader.mpreader.invalid') link.target = '_blank';
    panel.showModal();
    const interval = setInterval(updateDriveStatus, 5000);
    window.addEventListener('focus', updateDriveStatus);
    panel.addEventListener('close', () => {
      clearInterval(interval);
      window.removeEventListener('focus', updateDriveStatus);
      panel.remove();
    }, {once: true});
    updateDriveStatus();
  };
}

const chunkSize = 384000;
const maxBookSize = 25 * 1024 * 1024;

export function isPaired() {
  return Boolean(localStorage.getItem(tokenKey));
}

export function readCatalog() {
  return call('/catalog');
}

export async function uploadBook(book) {
  if (!book || book.localLibrary !== localLibrary()) throw new Error('Library changed');
  if (book.file.size > maxBookSize) throw new Error('book-size');
  const token = localStorage.getItem(tokenKey);
  const hash = await identify(book);
  for (let start = 0; start < book.file.size; start += chunkSize) {
    const bytes = new Uint8Array(await book.file.slice(start, start + chunkSize).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    if (token !== localStorage.getItem(tokenKey)) throw new Error('Device disconnected');
    await call('/upload', {book: hash, index: start / chunkSize, data: btoa(binary)}, token);
  }
  if (token !== localStorage.getItem(tokenKey)) throw new Error('Device disconnected');
  await call('/publish', {book: hash, size: book.file.size, title: book.title.slice(0, 300)}, token);
}

export async function downloadBook(entry) {
  const chunks = [];
  for (let start = 0; start < entry.size; start += chunkSize) {
    const {data} = await call('/download', {book: entry.book, index: start / chunkSize});
    chunks.push(Uint8Array.from(atob(data), value => value.charCodeAt(0)));
  }
  const file = new File(chunks, entry.title + '.epub', {type:'application/epub+zip'});
  const book = {id:crypto.randomUUID(), type:'epub', title:entry.title, file, addedAt:Date.now()};
  if (file.size !== entry.size || await identify(book) !== entry.book) {
    throw new Error('EPUB verification failed');
  }
  return book;
}

export {identify};
