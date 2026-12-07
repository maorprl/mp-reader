import {localLibrary} from './sync.js';
const DB_NAME='mp-reader'; const STORE='books'; const HISTORY='highlight_history';
function connect(){return new Promise((resolve,reject)=>{const request=indexedDB.open(DB_NAME,2);request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains(STORE))db.createObjectStore(STORE,{keyPath:'id'});if(!db.objectStoreNames.contains(HISTORY)){const history=db.createObjectStore(HISTORY,{autoIncrement:true});history.createIndex('bookId','bookId');}};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
async function useStore(mode,action){const db=await connect();return new Promise((resolve,reject)=>{const transaction=db.transaction(STORE,mode);const request=action(transaction.objectStore(STORE));request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);transaction.oncomplete=()=>db.close();transaction.onerror=()=>reject(transaction.error);});}
const scopeOf = book => book.localLibrary ?? 'legacy';
export async function allBooks() {
  const scope = localLibrary();
  if (!scope) return [];
  const books = await useStore('readonly', store => store.getAll());
  return books.filter(book => scopeOf(book) === scope).map(book => ({...book, localLibrary: scope}));
}
export async function getBook(id) {
  const scope = localLibrary();
  if (!scope) return;
  const book = await useStore('readonly', store => store.get(id));
  if (book && scopeOf(book) === scope && localLibrary() === scope) return {...book, localLibrary: scope};
}
export async function saveBook(book) {
  const scope = localLibrary();
  if (!scope) throw new Error('No connected library');
  book.localLibrary ??= scope;
  if (book.localLibrary !== scope) throw new Error('Library changed');
  // Store a lightweight highlight snapshot in the same committed transaction.
  // Never write the EPUB file into history. Existing notes survive migrations.
  const db = await connect();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE, HISTORY], 'readwrite');
    const books = tx.objectStore(STORE);
    const history = tx.objectStore(HISTORY);
    const previous = books.get(book.id);
    previous.onsuccess = () => {
      const oldHighlights = previous.result?.highlights ?? [];
      const nextHighlights = book.highlights ?? [];
      if (JSON.stringify(oldHighlights) !== JSON.stringify(nextHighlights)) {
        const at = Date.now();
        if (previous.result) history.add({bookId: book.id, at, highlights: oldHighlights});
        history.add({bookId: book.id, at, highlights: nextHighlights});
      }
      books.put(book);
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
    tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Save aborted')); };
  });
}
export const removeBook=id=>useStore('readwrite',s=>s.delete(id));

// Read-only access to local recovery snapshots. No sync or remote mutation.
export async function highlightHistory(bookId) {
  const db = await connect();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HISTORY, 'readonly');
    const request = tx.objectStore(HISTORY).index('bookId').getAll(bookId);
    request.onsuccess = () => resolve(request.result ?? []);
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => db.close();
    tx.onerror = () => reject(tx.error);
  });
}
