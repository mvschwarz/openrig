// A place's existing tab store. A cross-place handoff can deliberately use the receiving place's same store.
export function placeStore(place, storage = () => sessionStorage) {
  const ns = `studio:${place}:`;
  return {
    get: (k, d = null) => { try { const v = storage().getItem(ns + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set: (k, v) => { try { storage().setItem(ns + k, JSON.stringify(v)); } catch { /* private mode: view state only */ } },
    forPlace: (name) => placeStore(name, storage),
  };
}
