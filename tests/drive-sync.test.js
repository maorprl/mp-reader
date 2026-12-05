import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import worker from '../cloudflare/worker.js';
import {mergeHighlights} from '../shared/merge-highlights.js';

test('merges offline edits and preserves competing versions of a note', () => {
  const base = [{cfi: 'one', note: 'Original'}, {cfi: 'two', note: 'Remove'}];
  const local = [{cfi: 'one', note: 'Phone'}, {cfi: 'three', note: 'New'}];
  const remote = [{cfi: 'one', note: 'Poke'}, base[1], {cfi: 'four', note: 'Another'}];
  assert.deepEqual(mergeHighlights(base, local, remote), [
    {cfi: 'one', note: 'Poke', noteVersions: ['Phone']}, remote[2], local[1],
  ]);
});

function makeDatabase() {
  const sqlite = new DatabaseSync(':memory:');
  const prepare = (sql, values = []) => ({
    bind: (...args) => prepare(sql, args),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({results: sqlite.prepare(sql).all(...values)}),
    run: async () => ({meta: sqlite.prepare(sql).run(...values)}),
    execute() {
      const stmt = sqlite.prepare(sql);
      return stmt.columns().length ? {results: stmt.all(...values)} : {meta: stmt.run(...values)};
    },
  });
  return {prepare, batch: async statements => statements.map(statement => statement.execute())};
}

test('pairs Drive and exports notes to a single file across devices and retries', async t => {
  const writes = new Map();
  const requests = [];
  let failFirstCreate = true;
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const u = new URL(url);
    requests.push([u.pathname, options.method]);
    if (u.hostname === 'oauth2.googleapis.com') {
      return Response.json({access_token: 'access', refresh_token: 'refresh',
        scope: 'https://www.googleapis.com/auth/drive.file'});
    }
    if (u.pathname.endsWith('/generateIds')) return Response.json({ids: ['note-file']});
    if (u.pathname === '/drive/v3/files' && !options.method) return Response.json({files: []});
    if (u.pathname === '/drive/v3/files') return Response.json({id: 'folder'});
    if (u.pathname.startsWith('/upload/drive/v3/files')) {
      const id = u.pathname.split('/')[5] ?? 'note-file';
      if (options.method === 'PATCH' && !writes.has(id)) return new Response(null, {status: 404});
      const body = options.body.split('\r\n\r\n')[2].split('\r\n--')[0];
      writes.set(id, JSON.parse(body));
      if (options.method === 'POST' && failFirstCreate) {
        failFirstCreate = false;
        return new Response(null, {status: 503});
      }
      return Response.json({id});
    }
    throw new Error('Unexpected request');
  });
  t.mock.method(console, 'error', () => {});
  const env = {DB: makeDatabase(), LIBRARY_PASSWORD: 'sample', GOOGLE_CLIENT_ID: 'client',
    GOOGLE_CLIENT_SECRET: 'secret', GOOGLE_REDIRECT_URI: 'https://example.com/drive/callback'};
  const jobs = [];
  const ctx = {waitUntil: task => jobs.push(task)};
  const flush = async () => Promise.all(jobs.splice(0));
  const post = (path, data, token) => worker.fetch(new Request('https://example.com' + path, {
    method: 'POST', body: JSON.stringify(data),
    headers: token ? {Authorization: 'Bearer ' + token} : {},
  }), env, ctx).then(response => response.json());
  const {token: phone} = await post('/recover', {code: 'sample'});
  const {token: poke} = await post('/recover', {code: 'sample'});
  const book = 'a'.repeat(64);
  const title = 'ספר לדוגמה';
  const setNotes = (token, base, value) => post('/book', {book, title, changes: {highlights: {base, value}}}, token);
  const first = [{cfi: 'first', note: 'Before connecting', text: 'Quote'}];
  assert.equal((await setNotes(phone, 0, first)).highlightsWritten, true);
  await flush();
  const {url} = await post('/drive/connect', {}, phone);
  const oauth = new URL(url);
  assert.equal(oauth.searchParams.get('access_type'), 'offline');
  const callback = new URL(env.GOOGLE_REDIRECT_URI);
  callback.searchParams.set('state', oauth.searchParams.get('state'));
  callback.searchParams.set('code', 'auth-code');
  assert.equal((await worker.fetch(new Request(callback), env, ctx)).status, 200);
  assert.equal((await worker.fetch(new Request(callback), env, ctx)).status, 400);
  assert.equal((await post('/drive/status', {}, poke)).pending, 1);
  await flush();
  assert.equal(writes.get('note-file').title, title);
  assert.deepEqual(writes.get('note-file').notes, first);
  assert.equal((await post('/drive/status', {}, poke)).pending, 1);
  await flush();
  await env.DB.prepare('UPDATE drive_books SET due=0').run();
  worker.scheduled(null, env, ctx);
  await flush();
  assert.equal((await post('/drive/status', {}, poke)).pending, 0);
  const second = {cfi: 'second', note: 'Poke'};
  const phoneEdit = {...first[0], note: 'Phone'};
  assert.equal((await setNotes(phone, 1, [phoneEdit])).highlightsWritten, true);
  const lostRace = await setNotes(poke, 1, [...first, second]);
  assert.equal(lostRace.highlightsWritten, false);
  const latest = lostRace.fields.highlights;
  assert.equal((await setNotes(poke, latest.rev, mergeHighlights(first, [...first, second], latest.value))).highlightsWritten, true);
  await flush();
  worker.scheduled(null, env, ctx);
  await flush();
  assert.deepEqual(writes.get('note-file').notes, [phoneEdit, second]);
  assert.equal((await setNotes(phone, 3, [])).highlightsWritten, true);
  await flush();
  assert.deepEqual(writes.get('note-file').notes, []);
  assert.equal(requests.filter(([path]) => path.endsWith('/generateIds')).length, 1);
  assert.equal(writes.size, 1);
});
