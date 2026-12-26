const pattern = text => new RegExp(`^${text.split('*').map(s => s.replace(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*')}$`, 's');
const matcher = list => { const all = list.map(pattern); return name => all.some(p => p.test(name)); };

/** name => whether every one of the rules {allow?, deny?} lets the tool through. */
export function toolFilter(...rules) {
  const checks = rules.filter(Boolean).map(({allow, deny}) => {
    const allowed = allow && matcher(allow), denied = deny && matcher(deny);
    return name => (!allowed || allowed(name)) && !denied?.(name);
  });
  return name => checks.every(check => check(name));
}
