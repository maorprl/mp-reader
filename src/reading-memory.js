// Local-first reading history and optional memory review. No generated AI claims.
const DAY = 86400000;
const MAX_SESSIONS = 200;

export function createReadingMemory(book, persist, compare = (a, b) => String(a).localeCompare(String(b))) {
  book.readingSessions ??= [];
  const previous = book.readingSessions.at(-1);
  const gap = previous?.endedAt ? Date.now() - previous.endedAt : 0;
  let startedAt = Date.now();
  let sessionId = crypto.randomUUID();
  let startCfi = null;
  let lastCfi = null;
  let minCfi = null;
  let maxCfi = null;
  let movements = 0;
  let dirty = false;
  let lastActiveAt = Date.now();
  // A session ID is regenerated whenever inactivity starts a new session.

  function observe(cfi) {
    if (!cfi) return;
    const now = Date.now();
    if (now - lastActiveAt > 30 * 60000) {
      finish().catch(console.error);
      startedAt = now;
      sessionId = crypto.randomUUID();
      startCfi = null;
      lastCfi = null;
      minCfi = null;
      maxCfi = null;
      movements = 0;
    }
    lastActiveAt = now;
    if (!startCfi) startCfi = cfi;
    if (!minCfi || compareCfi(cfi, minCfi, compare) < 0) minCfi = cfi;
    if (!maxCfi || compareCfi(cfi, maxCfi, compare) > 0) maxCfi = cfi;
    if (lastCfi && lastCfi !== cfi) movements++;
    lastCfi = cfi;
    dirty = true;
  }

  async function finish() {
    if (!dirty || !startCfi || !lastCfi) return;
    const existing = book.readingSessions.find(entry => entry.id === sessionId);
    const record = {id: sessionId, startedAt, endedAt: Date.now(), startCfi, endCfi: lastCfi, minCfi, maxCfi, movements};
    // A short visit to check a note is not a completed reading session.
    if (record.endedAt - startedAt < 5 * 60000 && movements < 2) return;
    if (existing) Object.assign(existing, record);
    else book.readingSessions.push(record);
    book.readingSessions = book.readingSessions.slice(-MAX_SESSIONS);
    await persist(book);
    dirty = false;
  }
  return {observe, finish, offer: gap >= 3 * DAY, previous};
}

function compareCfi(a, b, comparator) {
  try { return comparator(a, b); } catch { return 0; }
}
const trunc = (value, limit = 600) => String(value ?? '').trim().slice(0, limit);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function openReadingMemory(book, epub, {onClose} = {}) {
  const sessions = [...(book.readingSessions ?? [])].reverse();
  const highlights = book.highlights ?? [];
  const compare = epub?.epubcfi?.compare?.bind(epub.epubcfi) ??
    ((a, b) => String(a).localeCompare(String(b)));
  const dialog = document.createElement('dialog');
  dialog.className = 'memory-dialog';
  dialog.dir = 'rtl';
  const heading = element('h2', 'רענון זיכרון');
  const description = element('p', 'בחר סשנים לרענון. ההדגשות וההערות מוצגות מתוך הספר שלך; אין כאן סיכום AI.');
  const chooser = element('div', null, 'memory-choices');
  const range = element('select');
  for (const [value, name] of [
    ['1', 'הסשן האחרון'], ['3', '3 הסשנים האחרונים'],
    ['5', '5 הסשנים האחרונים'], ['all', 'כל הסשנים'],
    ['custom', 'בחירה ידנית'],
  ]) {
    const option = element('option', name);
    option.value = value;
    range.append(option);
  }
  range.value = sessions.length >= 3 ? '3' : 'all';
  range.disabled = !sessions.length;
  const custom = element('div', null, 'memory-sessions');
  const checks = [];
  for (const session of sessions) {
    const label = element('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = session.id;
    const date = new Date(session.startedAt).toLocaleDateString('he-IL');
    label.append(input, document.createTextNode(' ' + date));
    custom.append(label);
    checks.push(input);
  }
  const depth = element('select');
  for (const [value, name] of [['short', 'קצר'], ['normal', 'רגיל'], ['deep', 'מעמיק']]) {
    const option = element('option', name);
    option.value = value;
    depth.append(option);
  }
  depth.value = 'normal';
  const action = element('button', 'הצג רענון');
  action.type = 'button';
  const close = element('button', 'חזרה לקריאה');
  close.type = 'button';
  const output = element('section', null, 'memory-output');
  const controls = element('div', null, 'memory-actions');
  controls.append(action, close);
  const labelRange = element('label', 'טווח קריאה');
  labelRange.append(range);
  const labelDepth = element('label', 'עומק הרענון');
  labelDepth.append(depth);
  chooser.append(labelRange, custom, labelDepth);
  dialog.append(heading, description, chooser, controls, output);
  document.body.append(dialog);
  const showCustom = () => { custom.hidden = range.value !== 'custom'; };
  range.onchange = showCustom;
  showCustom();
  close.onclick = () => dialog.close();
  dialog.addEventListener('close', () => {dialog.remove();onClose?.();}, {once:true});

  function selected() {
    if (range.value === 'all') return sessions;
    if (range.value === 'custom')
      return sessions.filter(s => checks.some(c => c.checked && c.value === s.id));
    return sessions.slice(0, Number(range.value));
  }
  action.onclick = () => {
    output.replaceChildren();
    const chosen = selected();
    const unique = new Map();
    if (chosen.length) {
      for (const session of chosen) {
        // Conservative interval: endpoints only; a session may have involved revisiting pages.
        const bounds = [session.minCfi ?? session.startCfi, session.maxCfi ?? session.endCfi].filter(Boolean).sort(compare);
        for (const entry of highlights) {
          if (!entry.cfi || !bounds.length) continue;
          if (compareCfi(entry.cfi, bounds[0], compare) >= 0 &&
              compareCfi(entry.cfi, bounds.at(-1), compare) <= 0)
            unique.set(entry.cfi, entry);
        }
      }
    } else if (!sessions.length) {
      // Older books have no tracked reading sessions: show highlights only.
      for (const entry of highlights) if (entry.cfi) unique.set(entry.cfi, entry);
    }
    let items = [...unique.values()].sort((a,b)=>compare(a.cfi,b.cfi));
    const limit = depth.value === 'short' ? 5 : depth.value === 'normal' ? 15 : 60;
    items = items.slice(-limit);
    if (!items.length) {
      output.append(element('p', sessions.length ?
        'לא נמצאו הדגשות בטווח הזה. בחר טווח אחר או המשך לקרוא.' :
        'אין עדיין סשנים מתועדים. אפשר לראות כאן הדגשות קיימות לאחר שיתחיל מעקב קריאה.'));
      return;
    }
    output.append(element('h3', 'הקטעים שסימנת'));
    const list = element('ol');
    for (const entry of items) {
      const li = element('li');
      li.append(element('blockquote', trunc(entry.text) || 'קטע מסומן ללא טקסט שמור'));
      if (entry.note) li.append(element('p', 'הערה שלך: ' + trunc(entry.note)));
      list.append(li);
    }
    output.append(list);
    const quiz = element('button', 'בדיקת זיכרון (לא חובה)');
    quiz.type = 'button';
    quiz.onclick = () => {
      quiz.remove();
      const first = items.find(entry => entry.text);
      if (!first) return;
      output.append(element('h3', 'מה אתה זוכר מהקטע שסימנת?'));
      const reveal = element('button', 'הצג את הקטע המקורי');
      reveal.type = 'button';
      reveal.onclick = () => {
        reveal.replaceWith(element('blockquote', trunc(first.text, 1200)));
      };
      output.append(reveal);
    };
    output.append(quiz);
  };
  dialog.showModal();
}

export function offerReadingMemory(book, epub) {
  const existing = document.querySelector('.memory-offer');
  existing?.remove();
  const wrapper = element('div', null, 'memory-offer');
  wrapper.dir = 'rtl';
  wrapper.append(element('span', 'חזרת לספר אחרי הפסקה. רוצה לרענן את הזיכרון?'));
  const yes = element('button', 'רענון זיכרון');
  const no = element('button', 'המשך לקרוא');
  yes.onclick = () => {wrapper.remove();openReadingMemory(book, epub);};
  no.onclick = () => wrapper.remove();
  wrapper.append(yes, no);
  document.body.append(wrapper);
  return () => wrapper.remove();
}
