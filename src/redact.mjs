/**
 * Returns text => text without any secret value of the store, in the forms in which a server or a library may echo it.
 * Its `value` does the same for every string inside a JSON value.
 */
export function redactor(store) {
  const text = input => {
    const forms = new Set();
    for (const v of store.secretValues) {
      const b64 = Buffer.from(v).toString('base64');
      for (const f of [v, JSON.stringify(v).slice(1, -1), encodeURIComponent(v), b64, b64.replace(/=+$/, ''), Buffer.from(v).toString('base64url')]) forms.add(f);
    }
    let out = String(input);
    // Longer forms first, so that no part of one is left behind.
    for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replaceAll(f, '***');
    return out;
  };
  const value = v => typeof v === 'string' ? text(v) : Array.isArray(v) ? v.map(value)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), value(x)])) : v;
  return Object.assign(text, {value});
}
