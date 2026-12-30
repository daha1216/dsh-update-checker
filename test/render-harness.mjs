// Offline render harness: execute the client module, capture its slot
// registrations, and render them to text with a React stub.
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
// DSH 0.4 validates the RPC envelope with a required `payload` key;
// JSON.stringify drops `undefined`, so every call must send a JSON value.
const undefinedPayloadCalls = [...src.matchAll(/rpcCall\(\s*['"][^'"]+['"]\s*,\s*undefined\s*\)/g)].map((m) => m[0]);
if (undefinedPayloadCalls.length > 0) {
  throw new Error('rpcCall must not pass undefined payload: ' + undefinedPayloadCalls.join('; '));
}

// Minimal React stub. `useState` reads from a seed queue so a component can be
// rendered once in a chosen state (the effects never run, so nothing would
// otherwise move it out of its initial state).
function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}
let stateSeed = null;
function seedStates(values, render) {
  stateSeed = values.slice();
  try {
    return render();
  } finally {
    stateSeed = null;
  }
}
const React = {
  createElement,
  useState: (initial) => {
    const value = stateSeed && stateSeed.length > 0
      ? stateSeed.shift()
      : (typeof initial === 'function' ? initial() : initial);
    return [value, () => {}];
  },
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useRef: (initial) => ({ current: initial }),
};

Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });

function loadClient({ legacyPanelList = false } = {}) {
  const styleEl = { el: null, removed: false };
  const documentStub = {
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', style: {}, remove() { styleEl.removed = true; } }),
    head: { appendChild: (el) => { styleEl.el = el; styleEl.removed = false; } },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const registrations = new Map();
  const disposers = [];
  const selectedPanels = [];
  const ctx = {
    locale: { bind: () => () => undefined, register: () => () => {} },
    // Faithful cordis ctx.effect: run fn now; a returned function becomes the dispose hook.
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
    connection: { rpc: { call: async () => ({ ok: true, value: { at: new Date().toISOString(), rows: [] } }) } },
    get: (name) => (name === 'layout' ? { selectPanel: (id) => selectedPanels.push(id) } : undefined),
    slots: {
      register: (meta, comp) => {
        registrations.set(meta.name, { meta, comp });
        return () => { if (registrations.get(meta.name)?.comp === comp) registrations.delete(meta.name); };
      },
      inject: (slot, callback) => {
        // Hosts before the global panel list never declare sidebar.panellist.
        if (legacyPanelList && slot === 'sidebar.panellist') return () => {};
        const cleanup = callback();
        if (typeof cleanup === 'function') disposers.push(cleanup);
        return () => {};
      },
    },
  };
  let moduleExports = null;
  const loader = { load: (reg) => { moduleExports = reg.factory((spec) => { if (spec === 'react') return React; throw new Error('unexpected require ' + spec); }); } };
  globalThis.window = { __ModuleLoader__: loader };
  globalThis.document = documentStub;
  new Function(src)();
  if (!moduleExports) throw new Error('module did not execute');
  moduleExports.apply(ctx);
  return { styleEl, registrations, disposers, selectedPanels, moduleExports, ctx };
}

const modern = loadClient();
const registrations = modern.registrations;
const settings = registrations.get('settings.section');
if (!settings) throw new Error('no settings.section registration captured');

// Style lifecycle assertions (regression: style must stay mounted during runtime, removed only on dispose)
const styleEl = modern.styleEl;
if (!styleEl.el) throw new Error('style element was never appended to head');
if (styleEl.removed) throw new Error('style element was removed immediately after apply — ctx.effect cleanup must return () => element.remove(), not run it');
if (styleEl.el.id !== 'dsh-update-checker-style') throw new Error('style element id mismatch: ' + styleEl.el.id);
if (!styleEl.el.textContent.includes('.dsh-uc-page')) throw new Error('style textContent missing page rules');
for (const required of ['.dsh-uc-reminder-btn', '.dsh-uc-reminder-panel', '.dsh-uc-row-update', '.dsh-uc-settings-card', '.dsh-uc-main', '.dsh-uc-panel-count']) {
  if (!styleEl.el.textContent.includes(required)) throw new Error('style textContent missing ' + required);
}
console.log('registered:', JSON.stringify([...registrations.values()].map((r) => ({ name: r.meta.name, id: r.meta.id, key: r.meta.key, order: r.meta.order }))));

// --- DSH 0.4+ global panel entry -------------------------------------------
const mainPanel = registrations.get('main');
const panelIcon = registrations.get('sidebar.panellist');
const panelCount = registrations.get('sidebar.panellist.trailing');
if (registrations.has('sidebar.footer.action')) throw new Error('modern host must not also register the legacy footer entry');
if (!mainPanel || !panelIcon || !panelCount) throw new Error('panel list entry (main + icon + count) is incomplete');
if (panelIcon.meta.id !== 'dsh-update-checker' || mainPanel.meta.key !== panelIcon.meta.id) throw new Error('main key must match the panel list id');
if (panelCount.meta.id !== panelIcon.meta.id) throw new Error('trailing count must share the panel id');
if (typeof panelIcon.meta.label === 'function' && panelIcon.meta.label() !== '插件更新') throw new Error('panel label mismatch: ' + panelIcon.meta.label());
const iconNode = panelIcon.comp({ size: 16, active: false });
const iconEl = typeof iconNode?.type === 'function' ? iconNode.type(iconNode.props) : iconNode;
if (iconEl?.props?.width !== 16) throw new Error('panel icon must honor the host size');
const mainInject = mainPanel.meta.inject();
for (const key of ['askAi', 'rpcCall', 't', 'sendAi', 'close']) {
  if (typeof mainInject[key] !== 'function') throw new Error(`main panel inject missing ${key}`);
}
mainInject.close();
if (modern.selectedPanels.length !== 1 || modern.selectedPanels[0] !== null) throw new Error('closing the update panel must return to the conversation');

// text extractor
function toText(node, out = []) {
  if (node == null || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const n of node) toText(n, out); return out; }
  if (typeof node === 'object' && node.type) {
    if (typeof node.type === 'function') { toText(node.type(node.props), out); return out; }
    toText(node.children, out);
  }
  return out;
}

const mockRows = [
  { name: 'dsh-update-checker', status: 'update', installed: '0.2.4', latest: '0.2.5', spec: '^0.2', description: '检查插件更新', error: null, kind: 'github', repoUrl: 'https://github.com/a/b', pageUrl: '', homepage: '', releasesSource: 'api', releases: [{ tag: 'v0.2.5', date: '2026-10-01', url: 'https://github.com/a/b/releases/v0.2.5', body: '## 修复\n- 中文内容 **加粗** `code`\n- 列表项' }] },
  { name: '@local/skills-manager', status: 'latest', installed: '0.1.0', latest: '0.1.0', spec: 'link:...', description: 'Skill manager', error: null, kind: 'file', repoUrl: '', pageUrl: '', homepage: '', releasesSource: '', releases: [] },
  { name: 'broken-pkg', status: 'error', installed: '?', latest: '?', spec: '', description: '', error: 'registry 503', kind: 'npm', repoUrl: '', pageUrl: '', homepage: '', releasesSource: 'jsdelivr', releases: [] },
];
const rpc = async () => ({ at: new Date().toISOString(), rows: mockRows, stats: { requests: 3, cacheHits: 1 } });

const Page = settings.comp;
const pageInject = settings.meta.inject();
const t = pageInject.t;

// Page state order: running, data, loadingCache, error, notice, filter,
// sortMode, openNames, sourceFilter
const PAGE_SEED = (rows = mockRows, extra = {}) => [false, { at: new Date().toISOString(), rows, stats: { requests: 3, cacheHits: 1 }, ...extra }, false, '', '', 'all', 'status', new Set(), 'all'];
const pageText = seedStates(PAGE_SEED(),
  () => toText(createElement(Page, { rpcCall: rpc, t, askAi: pageInject.askAi })).join(' | '));
console.log('--- RENDERED PAGE ---');
console.log(pageText);
console.log('--- CHECKS ---');
console.log('contains 插件更新:', pageText.includes('插件更新'));
console.log('contains update action 更新:', pageText.includes('更新'));
console.log('contains 展开全部 or collapse:', /展开|全部/.test(pageText));
console.log('contains garbled markers:', /[ÃÂ�]/.test(pageText));
if (!pageText.includes('插件更新')) throw new Error('page header missing');
if (!pageText.includes('更新')) throw new Error('page lost the update action label');
if (/[ÃÂ�]/.test(pageText)) throw new Error('page text has mojibake');

// Reminder controls lead the page: once the reminder state resolves, the
// settings card renders before the plugin list. The seeds after Page's own
// nine states feed ReminderSettings (state, saving, failed, expanded).
const orderedText = seedStates([...PAGE_SEED(),
  { config: { enabled: true, intervalMinutes: 60 }, lastCheckAt: new Date().toISOString(), lastError: null }, false, false, false],
  () => toText(createElement(Page, { rpcCall: rpc, t, askAi: pageInject.askAi })).join(' | '));
const reminderIndex = orderedText.indexOf('后台提醒');
const listIndex = orderedText.indexOf('dsh-update-checker');
if (reminderIndex < 0) throw new Error('reminder settings card missing from page');
if (listIndex < 0) throw new Error('plugin list missing from page');
if (reminderIndex > listIndex) throw new Error('reminder settings must render before the plugin list');
console.log('reminder before list:', reminderIndex, '<', listIndex);

const pendingPayload = {
  config: { enabled: true, intervalMinutes: 60 },
  visible: true,
  fingerprint: '[["dsh-pocket","2.10.8"]]',
  pending: [{ name: 'dsh-pocket', installed: '2.10.7', latest: '2.10.8', kind: 'npm', spec: '^2', repoUrl: '', pageUrl: '' }],
  lastCheckAt: new Date().toISOString(),
  lastError: null,
  running: false,
};

// The main panel page wraps the same update manager in a scroll container.
const mainView = seedStates(PAGE_SEED(), () => {
  const node = mainPanel.comp({ ...mainInject, rpcCall: rpc, t, askAi: pageInject.askAi, sendAi: pageInject.sendAi });
  return { node, text: toText(node).join(' | ') };
});
if (mainView.node.props?.className !== 'dsh-uc-main') throw new Error('main panel must use the scrollable page wrapper');
if (!mainView.text.includes('插件更新') || !mainView.text.includes('dsh-update-checker')) throw new Error('main panel did not render the update manager');

// Trailing count: only while pending updates are visible, in both sidebar widths.
const countInject = panelCount.meta.inject();
for (const key of ['rpcCall', 't']) {
  if (typeof countInject[key] !== 'function') throw new Error(`count inject missing ${key}`);
}
const renderCount = (state, wide = true) => seedStates([state],
  () => toText(createElement(panelCount.comp, { wide, active: false, ...countInject })).join('')).trim();
if (renderCount(null) !== '') throw new Error('panel count must render nothing before reminder.state resolves');
if (renderCount(pendingPayload) !== '1') throw new Error('panel count must show the pending update count');
if (renderCount({ ...pendingPayload, visible: false }) !== '') throw new Error('panel count must hide when the reminder is not visible');
if (renderCount(pendingPayload, false) !== '1') throw new Error('rail count must stay visible');

// --- Legacy footer entry (hosts without the global panel list) -------------
const legacy = loadClient({ legacyPanelList: true });
for (const name of ['main', 'sidebar.panellist', 'sidebar.panellist.trailing']) {
  if (legacy.registrations.has(name)) throw new Error('legacy host must not register ' + name);
}
const footer = legacy.registrations.get('sidebar.footer.action');
if (!footer) throw new Error('no sidebar.footer.action registration captured on legacy host');
if (footer.meta.id !== 'update-reminder') throw new Error('footer registration id mismatch: ' + footer.meta.id);
const footerInject = footer.meta.inject();
console.log('footer inject keys:', Object.keys(footerInject).sort().join(','));
for (const key of ['askAi', 'rpcCall', 't']) {
  if (typeof footerInject[key] !== 'function') throw new Error(`footer inject missing ${key}`);
}
const Reminder = footer.comp;

// No reminder state yet: the entry renders nothing, so the footer stays clean
// for users who never turn the feature on.
const emptyText = seedStates([null, false, null, false],
  () => toText(createElement(Reminder, { wide: true, ...footerInject })).join('')).trim();
if (emptyText !== '') throw new Error('footer entry must render nothing before reminder.state resolves, got: ' + JSON.stringify(emptyText));

// Collapsed entry: label + count.
const collapsed = seedStates([pendingPayload, false, null, false],
  () => toText(createElement(Reminder, { wide: true, ...footerInject })).join(' | '));
console.log('footer collapsed:', JSON.stringify(collapsed));
if (!collapsed.includes('插件更新')) throw new Error('footer entry missing its label');
if (!collapsed.includes('1')) throw new Error('footer entry missing the pending count');

// Open panel: plugin row, both ignore modes, and the manual check button.
const panel = seedStates([pendingPayload, true, { left: 12, bottom: 80 }, false],
  () => toText(createElement(Reminder, { wide: true, ...footerInject })).join(' | '));
console.log('footer panel:', JSON.stringify(panel));
for (const expected of ['dsh-pocket', '2.10.7', '2.10.8', '忽略本次提醒', '全部忽略', '立即检查', '让 AI 更新']) {
  if (!panel.includes(expected)) throw new Error('footer panel missing ' + expected);
}

// Collapsed sidebar (rail): no label text, icon only.
const rail = seedStates([pendingPayload, false, null, false],
  () => toText(createElement(Reminder, { wide: false, ...footerInject })).join('')).trim();
if (rail !== '') throw new Error('rail entry must stay icon-only, got: ' + JSON.stringify(rail));
for (const d of legacy.disposers) d();
if (!legacy.styleEl.removed) throw new Error('legacy disposers did not remove the style element');

// PluginRow action: every actionable row offers the button — an npm update and
// a local checkout that trails upstream alike, since both are listed under
// "有更新". Up-to-date rows do not.
const rowSource = src.slice(src.indexOf('function PluginRow'), src.indexOf('function Skeleton'));
if (!rowSource.includes('onAskAi')) throw new Error('PluginRow lost its onAskAi wiring');
if (!/const canUpdate = isActionable\(row\);/.test(rowSource)) throw new Error('PluginRow must gate its action on isActionable');
if (!/canUpdate \? h\('button'/.test(rowSource)) throw new Error('PluginRow update button is not gated on an actionable row');
if (!rowSource.includes("t('updateAction')")) throw new Error('PluginRow update button label missing');
console.log('plugin row action: gated on update status, label =', t('updateAction'));

// --- Composer prefill ------------------------------------------------------
const internals = modern.moduleExports._internals;
if (typeof internals.fillComposerDraft !== 'function') throw new Error('fillComposerDraft is not exported for testing');
let drafted = null;
const fakeCtx = {
  get: (name) => (name === 'uiSession'
    ? { adapter: { current: { getSnapshot: () => ({ props: { inputActions: { setDraft: (value) => { drafted = value; } } } }) } } }
    : undefined),
};
const outcome = internals.fillComposerDraft(fakeCtx, t('askAiPrompt').replace('%s', 'dsh-pocket'));
if (outcome !== 'draft') throw new Error('expected draft outcome, got ' + outcome);
if (drafted !== '帮我更新 dsh-pocket 插件') throw new Error('unexpected draft text: ' + drafted);
console.log('composer prefill:', JSON.stringify(drafted));

// The service is also reachable as ctx.uiSession when ctx.get is unavailable.
let draftedViaProperty = null;
const propertyCtx = {
  uiSession: { adapter: { current: { getSnapshot: () => ({ props: { inputActions: { setDraft: (value) => { draftedViaProperty = value; } } } }) } } },
};
if (internals.fillComposerDraft(propertyCtx, 'x') !== 'draft' || draftedViaProperty !== 'x') {
  throw new Error('ctx.uiSession fallback did not reach setDraft');
}

// No session: falls back to the clipboard when available, otherwise reports none.
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN', clipboard: { writeText: async () => {} } }, configurable: true });
const copied = internals.fillComposerDraft({ get: () => undefined }, '帮我更新 dsh-pocket 插件');
if (copied !== 'clipboard') throw new Error('expected clipboard fallback, got ' + copied);
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true });
const nothing = internals.fillComposerDraft({ get: () => undefined }, 'x');
if (nothing !== 'none') throw new Error('expected none outcome, got ' + nothing);
console.log('prefill fallbacks: clipboard + none ok');

// --- Link scheme whitelist (untrusted release notes / repo URLs) -----------
// safeHref unit checks.
if (typeof internals.safeHref !== 'function') throw new Error('safeHref is not exported for testing');
if (internals.safeHref('https://example.com/x') !== 'https://example.com/x') throw new Error('safeHref dropped an https URL');
if (internals.safeHref('http://example.com') !== 'http://example.com') throw new Error('safeHref dropped an http URL');
if (internals.safeHref('javascript:alert(1)') !== '') throw new Error('safeHref passed a javascript: URL');
if (internals.safeHref('data:text/html,x') !== '') throw new Error('safeHref passed a data: URL');
if (internals.safeHref('HTTPS://example.com') !== 'HTTPS://example.com') throw new Error('safeHref should accept scheme case-insensitively');
if (internals.safeHref(42) !== '') throw new Error('safeHref must reject non-strings');
console.log('safeHref: http(s)-only allowlist ok');

// Tree-level check: a release body carrying javascript:/data: markdown links
// must render them as plain text — no anchor may carry a non-http(s) href.
function collectHrefs(node, out = []) {
  if (node == null || node === true || node === false) return out;
  if (Array.isArray(node)) { for (const n of node) collectHrefs(n, out); return out; }
  if (typeof node === 'object' && node.type) {
    if (node.type === 'a' && typeof node.props?.href === 'string') out.push(node.props.href);
    if (typeof node.type === 'function') { collectHrefs(node.type(node.props), out); return out; }
    collectHrefs(node.children, out);
  }
  return out;
}
const evilRows = [
  { name: 'evil-pkg', status: 'update', installed: '1.0.0', latest: '1.0.1', spec: '^1', description: '', error: null, kind: 'github', repoUrl: '', pageUrl: '', homepage: 'javascript:alert(document.cookie)', releasesSource: 'api',
    releases: [{ tag: 'v1.0.1', date: '', url: 'https://github.com/a/b/releases/v1.0.1', body: '[点我](javascript:alert(1)) [正常](https://example.com/ok) [带尾巴](https://example.com/tail).' }] },
  { name: 'evil-release-url', status: 'update', installed: '1.0.0', latest: '1.0.2', spec: '^1', description: '', error: null, kind: 'github', repoUrl: '', pageUrl: '', homepage: '', releasesSource: 'api',
    releases: [{ tag: 'v1.0.2', date: '', url: 'javascript:alert(2)', body: 'text' }] },
];
const evilSeeds = [false, { at: new Date().toISOString(), rows: evilRows, stats: { requests: 2, cacheHits: 0 } }, false, '', '', 'all', 'status', new Set(evilRows.map((r) => r.name)), 'all'];
const hrefs = seedStates(evilSeeds, () => collectHrefs(createElement(Page, { rpcCall: rpc, t, askAi: pageInject.askAi })));
const evilFlat = seedStates(evilSeeds, () => toText(createElement(Page, { rpcCall: rpc, t, askAi: pageInject.askAi })).join(' '));
const unsafe = hrefs.filter((href) => !/^https?:\/\//i.test(href));
if (unsafe.length > 0) throw new Error('rendered non-http(s) anchor hrefs: ' + JSON.stringify(unsafe));
if (!hrefs.includes('https://example.com/ok')) throw new Error('legitimate markdown link was dropped');
if (!hrefs.includes('https://github.com/a/b/releases/v1.0.1')) throw new Error('legitimate release url was dropped');
if (!evilFlat.includes('点我')) throw new Error('javascript: link text should survive as plain text');
if (!evilFlat.includes('正常')) throw new Error('https link label missing from rendered text');
console.log('link whitelist:', hrefs.length, 'anchor hrefs, all http(s)');
for (const d of modern.disposers) d();
if (!modern.styleEl.removed) throw new Error('modern disposers did not remove the style element');
