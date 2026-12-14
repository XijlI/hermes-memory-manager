// Desktop UI smoke test (node:test + jsdom + the shimmed SDK).
// Run via the helper script/tests/run-desktop-test.sh (bundles the plugin with esbuild).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
globalThis.Event = dom.window.Event;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mod = await import('./node_modules/.mm-desktop-test.mjs');
const plugin = mod.default;
const host = mod.host;
const queryClient = mod.queryClient;
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');

let rootNode = null;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const settle = async fn => {
  await act(async () => { await fn?.(); await tick(); });
  await act(async () => { await tick(); });
  await act(async () => { await tick(); });
};
const text = () => rootNode.textContent;
const button = label => [...rootNode.querySelectorAll('button')].find(el => el.textContent === label);
const buttonWith = part => [...rootNode.querySelectorAll('button')].find(el => el.textContent.includes(part));
const textareas = () => [...rootNode.querySelectorAll('textarea')];
const inputByLabel = label => rootNode.querySelector(`input[aria-label="${label}"]`);
const click = async (label, settleMore = 1) => {
  const el = typeof label === 'string' ? button(label) : label;
  assert.ok(el, `button not found: ${typeof label === 'string' ? label : label?.textContent}`);
  await settle(() => el.click());
  for (let i = 0; i < settleMore; i += 1) await settle();
};
const setNativeValue = (el, value) => {
  const proto = el instanceof dom.window.HTMLTextAreaElement
    ? dom.window.HTMLTextAreaElement.prototype
    : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
};
const typeInto = async (el, value) => { await settle(() => setNativeValue(el, value)); };

async function mount(rest) {
  queryClient.removeQueries();
  document.body.innerHTML = '';
  rootNode = document.createElement('div');
  document.body.appendChild(rootNode);
  host.state.connectionId.set('local');
  host.state.profile.set('default');
  host.notifications.length = 0;
  const contributions = [];
  const cleanups = [];
  const track = fn => { cleanups.push(fn); return fn; };
  const removeRow = row => {
    const i = contributions.findIndex(item => item.id === row.id && item.area === row.area);
    if (i >= 0) contributions.splice(i, 1);
  };
  plugin.register({
    source: 'plugin:memory-manager',
    rest,
    onDispose: track,
    onEvent: () => () => {},
    registerMany: rows => {
      rows.forEach(row => { removeRow(row); contributions.push(row); });
      return track(() => rows.forEach(removeRow));
    },
  });
  const root = createRoot(rootNode);
  await settle(() => root.render(contributions.find(row => row.area === 'routes').render()));
  await settle();
  return {
    contributions,
    async close() {
      await settle(() => { cleanups.forEach(fn => fn()); root.unmount(); });
      queryClient.removeQueries();
    },
  };
}

test('registers route, sidebar entry and palette command', async () => {
  const page = await mount(async path => { throw new Error(`unexpected GET ${path}`); });
  try {
    const areas = page.contributions.map(c => `${c.area}:${c.data.path || c.data.id}`);
    assert.deepEqual(areas, ['routes:/memory-manager', 'sidebar.nav:/memory-manager', 'palette:memory-manager.open']);
    assert.equal(page.contributions[1].data.label, 'Memory Manager');
    let navigated;
    host.navigate = path => { navigated = path; };
    page.contributions[2].data.run();
    assert.equal(navigated, '/memory-manager');
    assert.match(text(), /Memory Manager/);
  } finally { await page.close(); }
});

test('memory tab: entry cards, add, save, conflict, sub-tab switch, clear confirm', async () => {
  let memoryState = {
    target: 'memory', filename: 'MEMORY.md', exists: true, sha256: 'sha-1',
    entries: ['First fact', 'Second fact'], char_count: 22, char_limit: 5000, enabled: true,
    oversized_entry: false, mtime: 1700000000, size: 22, error: null,
  };
  let userState = {
    target: 'user', filename: 'USER.md', exists: true, sha256: 'sha-u',
    entries: ['User fact'], char_count: 9, char_limit: 1375, enabled: true,
    oversized_entry: false, mtime: 1700000000, size: 9, error: null,
  };
  let conflict = false;
  const calls = [];
  async function rest(path, opts = {}) {
    const method = opts.method || 'GET';
    calls.push({ path, method, body: opts.body });
    if (path === '/memory' && method === 'GET') {
      return { provider: null, targets: { memory: memoryState, user: userState } };
    }
    if (path === '/memory/memory' && method === 'PUT') {
      if (conflict) throw new Error('HTTP 409: {"detail":"MEMORY.md changed on disk since it was loaded (a chat or another editor saved it). Reload to get the latest version, then re-apply your edit."}');
      assert.equal(opts.body.base_sha, memoryState.sha256);
      memoryState = { ...memoryState, entries: opts.body.entries, sha256: `sha-${calls.length}` };
      return memoryState;
    }
    if (path === '/memory/memory/backups') return { backups: [{ name: '20260101-000000-000000.md', size: 22, mtime: 1700000000 }] };
    throw new Error(`unexpected ${method} ${path}`);
  }
  const page = await mount(rest);
  try {
    assert.match(text(), /Memory Manager/);
    assert.match(text(), /First fact|MEMORY\.md/);
    assert.equal(textareas().length, 2);
    assert.equal(textareas()[0].value, 'First fact');
    assert.equal(textareas()[1].value, 'Second fact');
    assert.match(text(), /24 \/ 5,000 chars/);

    // edit + save
    await typeInto(textareas()[0], 'First fact edited');
    assert.ok(button('Save changes'), 'dirty bar should offer Save changes');
    await click('Save changes', 2);
    const put = calls.filter(c => c.method === 'PUT').pop();
    assert.deepEqual(put.body.entries, ['First fact edited', 'Second fact']);
    assert.equal(put.body.base_sha, 'sha-1');
    assert.equal(textareas()[0].value, 'First fact edited');
    assert.match(text(), /Saved\. New sessions pick this up/);

    // add entry, fill, save
    await click('Add entry');
    assert.equal(textareas().length, 3);
    await click('Save changes'); // empty entry → client-side error
    assert.match(text(), /Some entries are empty/);
    await typeInto(textareas()[2], 'Third fact');
    await click('Save changes', 2);
    assert.equal(calls.filter(c => c.method === 'PUT').pop().body.entries.length, 3);

    // conflict from backend surfaces its detail
    conflict = true;
    await typeInto(textareas()[0], 'Conflicting edit');
    await click('Save changes', 1);
    assert.match(text(), /changed on disk since it was loaded/);
    assert.equal(textareas()[0].value, 'Conflicting edit');
    conflict = false;
    await click('Discard changes');
    assert.equal(textareas()[0].value, 'First fact edited');

    // sub-tab switch
    await click('User profile (USER.md)');
    assert.equal(textareas().length, 1);
    assert.equal(textareas()[0].value, 'User fact');
    assert.match(text(), /User fact|USER\.md/);

    // back to memory, delete every entry → Save asks to confirm clearing
    await click('Agent memory (MEMORY.md)');
    assert.equal(textareas().length, 3);
    const del1 = () => rootNode.querySelector('button[aria-label="Delete entry 1"]');
    assert.ok(del1());
    await click(del1());
    await click(del1());
    await click(del1());
    assert.equal(textareas().length, 0);
    assert.match(text(), /No entries yet/);
    await click('Save changes');
    assert.match(text(), /Clear MEMORY\.md\?/);
    await click('Clear all entries', 2);
    const clearPut = calls.filter(c => c.method === 'PUT').pop();
    assert.deepEqual(clearPut.body.entries, []);
    assert.equal(textareas().length, 0);

    // history dialog opens and lists the backup
    await click('History');
    assert.match(text(), /Backups of MEMORY\.md/);
    assert.match(text(), /20260101-000000-000000\.md/);
    await click('Close');
  } finally { await page.close(); }
});

test('learned skills: list, open, edit file, new skill, archive toggle/restore', async () => {
  const rec = {
    created_at: '2026-01-01T00:00:00+00:00', created_by: 'agent', pinned: false, locked: false,
    use_count: 3, view_count: 4, patch_count: 1, last_used_at: '2026-01-02T00:00:00+00:00', last_patched_at: null,
  };
  let skills = [
    { dir: 'cat/alpha', name: 'alpha', description: 'Does alpha things', category: 'cat', archived: false, state: 'active', mtime: 1, ...rec },
    { dir: 'beta', name: 'beta', description: 'Beta skill', category: '', archived: false, state: 'stale', mtime: 1, ...rec, created_by: 'learn' },
  ];
  const archivedGamma = { dir: '.archive/gamma', name: 'gamma', description: 'Old gamma', category: '', archived: true, state: 'archived', mtime: 1, ...rec };
  const skillFiles = {
    'cat/alpha': { 'SKILL.md': '---\nname: alpha\ndescription: Does alpha things\n---\n\n# alpha\n', 'references/guide.md': '# Guide\n' },
    'beta': { 'SKILL.md': '---\nname: beta\ndescription: Beta skill\n---\n\n# beta\n' },
    '.archive/gamma': { 'SKILL.md': '---\nname: gamma\ndescription: Old gamma\n---\n\n# gamma\n' },
  };
  const shas = { 'cat/alpha|SKILL.md': 's-a', 'cat/alpha|references/guide.md': 's-g', 'beta|SKILL.md': 's-b', '.archive/gamma|SKILL.md': 's-gm' };
  const calls = [];
  const detailOf = dir => {
    const s = [...skills, archivedGamma].find(x => x.dir === dir);
    const files = Object.keys(skillFiles[dir] || {}).map(path => ({
      path, size: skillFiles[dir][path].length, editable: path.endsWith('.md'),
      ...(path.endsWith('.md') ? {} : { reason: 'Binary file' }),
    }));
    return {
      dir, name: s.name, description: s.description, archived: s.archived, state: s.state,
      record: { created_by: s.created_by, created_at: s.created_at, pinned: false, locked: false, use_count: s.use_count, view_count: s.view_count, patch_count: s.patch_count, last_used_at: s.last_used_at, last_patched_at: null },
      files,
    };
  };
  async function rest(path, opts = {}) {
    const method = opts.method || 'GET';
    calls.push({ path, method, body: opts.body });
    const url = new URL(`http://x${path}`);
    if (url.pathname === '/skills' && method === 'GET') {
      const withArchived = url.searchParams.get('archived') === '1';
      return { skills: withArchived ? [...skills, archivedGamma] : skills, archived_count: 1 };
    }
    if (url.pathname === '/skills/detail') return detailOf(url.searchParams.get('dir'));
    if (url.pathname === '/skills/file' && method === 'GET') {
      const dir = url.searchParams.get('dir');
      const p = url.searchParams.get('path');
      const content = skillFiles[dir][p];
      return { dir, path: p, size: content.length, editable: true, content, sha256: shas[`${dir}|${p}`] };
    }
    if (url.pathname === '/skills/file' && method === 'PUT') {
      const { dir, path: p, content, base_sha: base } = opts.body;
      assert.equal(base, shas[`${dir}|${p}`]);
      skillFiles[dir][p] = content;
      shas[`${dir}|${p}`] = `new-${calls.length}`;
      return { dir, path: p, size: content.length, editable: true, content, sha256: shas[`${dir}|${p}`] };
    }
    if (url.pathname === '/skills' && method === 'POST') {
      const { name, description, category } = opts.body;
      const dir = category ? `${category}/${name}` : name;
      skills = [...skills, { dir, name, description, category: category || '', archived: false, state: 'active', mtime: 1, ...rec, created_by: 'learn' }];
      skillFiles[dir] = { 'SKILL.md': `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n` };
      shas[`${dir}|SKILL.md`] = 's-new';
      return detailOf(dir);
    }
    if (url.pathname === '/skills/archive' && method === 'POST') {
      const dir = opts.body.dir;
      const s = skills.find(x => x.dir === dir);
      skills = skills.filter(x => x.dir !== dir);
      skillFiles[`.archive/${s.name}`] = skillFiles[dir];
      shas[`.archive/${s.name}|SKILL.md`] = shas[`${dir}|SKILL.md`];
      return { ok: true, dir: `.archive/${s.name}`, name: s.name };
    }
    throw new Error(`unexpected ${method} ${path}`);
  }
  const page = await mount(rest);
  try {
    await click('Learned skills', 1);
    assert.match(text(), /alpha/);
    assert.match(text(), /beta/);
    assert.match(text(), /used 3/);

    // open alpha detail
    const preview = () => rootNode.querySelector('[data-md-preview]');
    await click(buttonWith('alpha'), 2);
    assert.match(text(), /skills\/cat\/alpha/);
    assert.match(text(), /Does alpha things/);
    assert.ok(buttonWith('references/guide.md'), 'support file listed');
    assert.equal(textareas().length, 1);
    assert.match(textareas()[0].value, /# alpha/);
    assert.ok(preview(), 'Markdown files open in Split mode with a live preview');
    assert.match(preview().textContent, /# alpha/);
    const mdContent = preview().querySelector('[data-md-preview-content]');
    assert.equal(mdContent.getAttribute('data-preview-only'), 'on');
    assert.equal(mdContent.getAttribute('data-media'), 'off');

    // Split panes share one height and their scrolls are linked proportionally
    const editorEl = textareas()[0];
    assert.equal(editorEl.parentElement.style.height, '460px');
    assert.equal(preview().style.height, '460px');
    Object.defineProperty(editorEl, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(editorEl, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(preview(), 'scrollHeight', { value: 500, configurable: true });
    Object.defineProperty(preview(), 'clientHeight', { value: 200, configurable: true });
    editorEl.scrollTop = 400; // 50% of 800
    await settle(() => editorEl.dispatchEvent(new window.Event('scroll', { bubbles: true })));
    assert.equal(preview().scrollTop, 150, 'preview follows the editor at 50% of its 300px range');
    // the preview's own scroll event from that programmatic move is swallowed, not echoed back
    await settle(() => preview().dispatchEvent(new window.Event('scroll', { bubbles: true })));
    assert.equal(editorEl.scrollTop, 400);
    preview().scrollTop = 75; // 25% of 300
    await settle(() => preview().dispatchEvent(new window.Event('scroll', { bubbles: true })));
    assert.equal(editorEl.scrollTop, 200, 'editor follows the preview at 25%');

    // preview follows unsaved edits live
    await typeInto(textareas()[0], textareas()[0].value + 'UNSAVED PREVIEW TOKEN');
    assert.match(preview().textContent, /UNSAVED PREVIEW TOKEN/);
    await click('Discard changes');
    assert.match(textareas()[0].value, /# alpha/);
    assert.ok(!/UNSAVED PREVIEW TOKEN/.test(preview().textContent));

    // Edit / Preview / Split modes
    await click('Preview');
    assert.ok(preview());
    assert.equal(textareas().length, 0);
    await click('Edit');
    assert.equal(preview(), null);
    assert.equal(textareas().length, 1);
    await click('Split');
    assert.ok(preview());
    assert.equal(textareas().length, 1);

    // switch to the guide file, edit, save
    await click(buttonWith('references/guide.md'), 1);
    assert.equal(textareas()[0].value, '# Guide\n');
    assert.ok(preview(), 'references/*.md is previewed too');
    await typeInto(textareas()[0], '# Guide v2\n');
    assert.match(preview().textContent, /# Guide v2/);
    await click('Save file', 2);
    const putFile = calls.find(c => c.method === 'PUT' && c.path === '/skills/file');
    assert.equal(putFile.body.path, 'references/guide.md');
    assert.equal(putFile.body.base_sha, 's-g');
    assert.equal(putFile.body.content, '# Guide v2\n');
    assert.equal(skillFiles['cat/alpha']['references/guide.md'], '# Guide v2\n');
    assert.match(text(), /Saved\./);

    // switch with unsaved changes asks first
    await typeInto(textareas()[0], 'dirty text');
    const skillMdRow = buttonWith('SKILL.md');
    await click(skillMdRow);
    assert.match(text(), /Discard unsaved changes\?/);
    await click('Discard and switch', 1);
    assert.match(textareas()[0].value, /# alpha/);

    // new skill dialog
    await click('New skill');
    assert.match(text(), /New learned skill/);
    await typeInto(inputByLabel('Skill name'), 'fresh-skill');
    await typeInto(inputByLabel('Skill description'), 'Use when fresh');
    await typeInto(inputByLabel('Skill category'), 'misc');
    await click('Create skill', 2);
    const postSkill = calls.find(c => c.method === 'POST' && c.path === '/skills');
    assert.deepEqual(postSkill.body, { name: 'fresh-skill', description: 'Use when fresh', category: 'misc' });
    assert.match(text(), /skills\/misc\/fresh-skill/);
    assert.match(textareas()[0].value, /name: fresh-skill/);

    // show archived → gamma appears, select it and restore
    const sw = rootNode.querySelector('button[role="switch"]');
    assert.ok(sw, 'show archived switch');
    assert.match(text(), /Show archived \(1\)/);
    await click(sw, 2);
    assert.ok(calls.some(c => c.path === '/skills?archived=1'));
    assert.match(text(), /Showing \d+ skills, including 1 archived/);
    assert.match(text(), /Archived \(1\)/);
    assert.match(text(), /gamma/);
    await click(buttonWith('gamma'), 2);
    assert.match(text(), /skills\/\.archive\/gamma/);
    await click('Restore');
    assert.match(text(), /Restore gamma\?/);
    // this fake rest has no restore handler: the failure must surface in the dialog
    await click('Restore skill');
    assert.match(text(), /unexpected POST \/skills\/restore/);

    // archive alpha via the confirm dialog
    await click(buttonWith('gamma'), 1);
    await click(buttonWith('alpha'), 2);
    await click('Archive');
    assert.match(text(), /Archive alpha\?/);
    await click('Archive skill', 2);
    assert.ok(calls.some(c => c.method === 'POST' && c.path === '/skills/archive' && c.body.dir === 'cat/alpha'));
  } finally { await page.close(); }
});

test('a profile without the agent half enabled shows guidance instead of entries', async () => {
  // What the gateway answers when the focused profile has not enabled the plugin.
  const rest = async path => {
    throw new Error(`HTTP 404: {"detail":"plugin 'memory-manager' is not enabled in this profile"} (GET ${path})`);
  };
  const page = await mount(rest);
  try {
    await settle(() => host.state.profile.set('research'));
    assert.match(text(), /Not enabled in this profile/);
    assert.match(text(), /hermes -p research plugins enable memory-manager/);
    await click('Learned skills', 1);
    assert.match(text(), /Not enabled in this profile/);
    assert.match(text(), /hermes -p research plugins enable memory-manager/);
  } finally { await page.close(); }
});
