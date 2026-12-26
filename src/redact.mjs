/** Returns text => text without any secret value of the store, in the forms in which a server or a library may echo it. */
export function redactor(store) {
  return text => {
    const forms = new Set();
    for (const v of store.secretValues) {
      const b64 = Buffer.from(v).toString('base64');
      for (const f of [v, encodeURIComponent(v), b64, b64.replace(/=+$/, ''), Buffer.from(v).toString('base64url')]) forms.add(f);
    }
    let out = String(text);
    // Longer forms first, so that no part of one is left behind.
    for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.replaceAll(f, '***');
    return out;
  };
}
