const pattern = text => new RegExp(`^${text.split('*').map(s => s.replace(/[\\^$.+?()[\]{}|]/g, '\\$&')).join('.*')}$`, 's');
const matcher = list => { const all = list.map(pattern); return name => all.some(p => p.test(name)); };

/** Whether the server marks a tool as one that changes nothing. A mark is the word of the server, not a proof. */
export const isReadOnly = tool => tool.annotations?.readOnlyHint === true;

/**
 * tool => whether every one of the rules {readOnly?, allow?, deny?} lets the tool of the server through;
 * `limited`: whether they limit anything.
 */
export function toolFilter(...rules) {
  const checks = rules.filter(Boolean).map(({readOnly, allow, deny}) => {
    const allowed = allow && matcher(allow), denied = deny && matcher(deny);
    return tool => (!readOnly || isReadOnly(tool)) && (!allowed || allowed(tool.name)) && !denied?.(tool.name);
  });
  return Object.assign(tool => checks.every(check => check(tool)), {limited: rules.some(r => r?.readOnly || r?.allow || r?.deny?.length)});
}
