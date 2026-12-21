import { parse as parseScript, tokTypes, type Token } from 'acorn';
import { parse } from 'parse5';

// Parse without evaluating scripts. This catches inert examples and broken
// edits. Only a browser test can verify that a handler actually runs.
function callsEmit(code: string, kind: 'script' | 'module' | 'handler') {
  if (!code.includes('emit')) return false;
  const tokens: Token[] = [];
  try {
    parseScript(code, {
      ecmaVersion: 'latest', sourceType: kind === 'module' ? 'module' : 'script',
      allowReturnOutsideFunction: kind === 'handler', onToken: tokens,
    });
  } catch { return false; }
  const named = (t: Token, name: string) => t?.type === tokTypes.name && code.slice(t.start, t.end) === name;
  return tokens.some((token, i) => named(token, 'rei2') && tokens[i + 1]?.type === tokTypes.dot &&
    named(tokens[i + 2], 'emit') && tokens[i + 3]?.type === tokTypes.parenL);
}

export function hasEventHook(html: string) {
  const nodes = [...parse(html).childNodes];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (!('tagName' in node)) continue;
    for (const child of node.childNodes) nodes.push(child);
    for (const attr of node.attrs) {
      if (/^on[a-z]+$/.test(attr.name) && callsEmit(attr.value, 'handler')) return true;
    }
    if (node.tagName !== 'script' || node.attrs.some(a => a.name === 'src')) continue;
    const type = node.attrs.find(a => a.name === 'type')?.value.trim().toLowerCase() ?? '';
    if (type && type !== 'module' && !/^(text|application)\/(java|ecma)script$/.test(type)) continue;
    const script = node.childNodes.map(child => 'value' in child ? child.value : '').join('');
    if (callsEmit(script, type === 'module' ? 'module' : 'script')) return true;
  }
  return false;
}
