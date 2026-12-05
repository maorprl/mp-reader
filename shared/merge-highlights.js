const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function mergeHighlights(base, local, remote) {
  const index = entries => new Map(entries.map(entry => [entry.cfi, entry]));
  const before = index(base);
  const edited = index(local);
  const result = index(remote);
  for (const cfi of new Set([...before.keys(), ...edited.keys()])) {
    const previous = before.get(cfi);
    const next = edited.get(cfi);
    const current = result.get(cfi);
    if (same(previous, next) || same(next, current)) continue;
    if (same(previous, current)) {
      if (next) result.set(cfi, next);
      else result.delete(cfi);
    } else if (next && !current) {
      result.set(cfi, next);
    } else if (next && current) {
      const versions = new Set([
        ...(current.noteVersions ?? []), ...(next.noteVersions ?? []), next.note,
      ]);
      versions.delete(current.note);
      const noteVersions = [...versions].filter(Boolean);
      if (noteVersions.length) result.set(cfi, {...current, noteVersions});
    }
  }
  return [...result.values()];
}
