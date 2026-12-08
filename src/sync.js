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

// Merge by stable EPUB CFI. No deletion may be inferred from an older snapshot.
// Until explicit tombstones are supported, removed highlights can reappear after sync.
function mergeHighlights(local = [], remote = []) {
  const result = local.map(item => ({...item}));
  const seen = new Map(result.map((item, index) => [item.cfi, index]));
  for (const item of remote) {
    if (!item?.cfi) continue;
    const index = seen.get(item.cfi);
    if (index === undefined) {
      seen.set(item.cfi, result.length);
      result.push({...item});
      continue;
    }
    const existing = result[index];
    const ranges = [...new Set([...(existing.additionalRanges ?? []), ...(item.additionalRanges ?? [])])];
    if (ranges.length) existing.additionalRanges = ranges;
    // Preserve both differing notes rather than silently discarding either.
    if (!existing.note && item.note) existing.note = item.note;
    else if (existing.note && item.note && existing.note !== item.note &&
             !existing.note.includes(item.note)) {
      existing.note += '\\n\\n[Note from another device]\\n' + item.note;
    }
  }
  return result;
}

export async function syncBook(book, persist, canApply = () => true, {preserveReadingPosition = false} = {}) {
  if (book.localLibrary && book.localLibrary !== localLibrary()) return;
  const token = localStorage.getItem(tokenKey);
  if (!token || book.type !== 'epub') return;
  const hash = await identify(book);
  const key = 'mp-reader-sync:' + token + ':' + hash;
  const earlier = pending.get(key) ?? Promise.resolve();
  const next = earlier.catch(() => {}).then(async () => {
    if (localStorage.getItem(tokenKey) !== token) return;
    const baseline = JSON.parse(localStorage.getItem(key) || '{}');
    const regularFields = fields.filter(field => field !== 'highlights');
    const snapshot = Object.fromEntries(regularFields.map(field =>
      [field, book[field] ?? (field === 'location' ? null : [])]));
    const changes = {};
    for (const field of regularFields) {
      const value = snapshot[field];
      if (baseline[field] ? JSON.stringify(value) !== JSON.stringify(baseline[field].value) :
          (Array.isArray(value) ? value.length : value != null)) {
        changes[field] = {value, base: baseline[field]?.rev ?? 0};
      }
    }

    // Read the cloud version first, without writing the local highlight snapshot.
    const {fields: remote} = await call('/book', {book: hash, changes}, token);
    if (localStorage.getItem(tokenKey) !== token) return;
    const apply = Boolean(persist && canApply());
    let changed = false;
    for (const field of regularFields) {
      if (!remote[field]) continue;
      if (JSON.stringify(book[field] ?? (field === 'location' ? null : [])) !==
          JSON.stringify(snapshot[field])) continue;
      if (JSON.stringify(snapshot[field]) === JSON.stringify(remote[field].value)) continue;
      if (!apply || (preserveReadingPosition && field === 'location')) continue;
      if (Array.isArray(book[field])) book[field].splice(0, book[field].length, ...remote[field].value);
      else book[field] = remote[field].value;
      changed = true;
    }

    const cloudHighlights = Array.isArray(remote.highlights?.value) ? remote.highlights.value : [];
    const localHighlights = book.highlights ?? [];
    const combined = mergeHighlights(localHighlights, cloudHighlights);
    if (apply && JSON.stringify(localHighlights) !== JSON.stringify(combined)) {
      if (Array.isArray(book.highlights)) book.highlights.splice(0, book.highlights.length, ...combined);
      else book.highlights = combined;
      changed = true;
    }
    // Commit the merged local copy, including a recovery snapshot, before cloud writes.
    if (changed) await persist(book);

    let confirmed = remote.highlights;
    if (apply && JSON.stringify(book.highlights ?? []) !== JSON.stringify(cloudHighlights)) {
      let desired = book.highlights ?? [];
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await call('/book', {
          book: hash, changes: {highlights: {value: desired, base: confirmed?.rev ?? 0}},
        }, token);
        if (localStorage.getItem(tokenKey) !== token) return;
        confirmed = response.fields.highlights;
        if (JSON.stringify(confirmed?.value ?? []) === JSON.stringify(desired)) break;
        desired = mergeHighlights(book.highlights ?? [], confirmed?.value ?? []);
        if (JSON.stringify(desired) !== JSON.stringify(book.highlights ?? [])) {
          if (Array.isArray(book.highlights)) book.highlights.splice(0, book.highlights.length, ...desired);
          else book.highlights = desired;
          await persist(book);
        }
      }
      if (JSON.stringify(confirmed?.value ?? []) !== JSON.stringify(book.highlights ?? []))
        throw new Error('Highlight sync conflict: local copy was preserved');
    }

    const acknowledged = Object.fromEntries(regularFields.flatMap(field => {
      if (!remote[field]) return [];
      if ((apply && JSON.stringify(book[field] ?? (field === 'location' ? null : [])) === JSON.stringify(remote[field].value)) ||
          JSON.stringify(snapshot[field]) === JSON.stringify(remote[field].value))
        return [[field, remote[field]]];
      return baseline[field] ? [[field, baseline[field]]] : [];
    }));
    if (confirmed && JSON.stringify(confirmed.value) === JSON.stringify(book.highlights ?? []))
      acknowledged.highlights = confirmed;
    localStorage.setItem(key, JSON.stringify(acknowledged));
  });
  pending.set(key, next);
  try { await next; }
  finally { if (pending.get(key) === next) pending.delete(key); }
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
    panel.addEventListener('close', () => panel.remove(), {once: true});
    panel.showModal();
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
