// The Apple-platform surfaces outside the app's window (share sheet, widgets, Live Activity, menu bar item).
// They are Swift, built by Xcode; what can be held to here is what they share with the daemon and with each
// other: the JSON a widget reads, the keys of a Live Activity push, the app group, the links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';

const app = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');
const read = (p: string) => readFileSync(join(app, p), 'utf8');
const shared = read('Shared/Shared.swift');
/** The body of a Swift type: from the line that declares it to the closing brace at the same indent. */
const body = (src: string, decl: string) => {
  const at = src.indexOf(decl);
  assert.ok(at >= 0, `${decl} is declared`);
  const indent = src.slice(src.lastIndexOf('\n', at) + 1, at);
  return src.slice(at, src.indexOf(`\n${indent}}`, at));
};
/** The stored properties of a Swift struct, one level in: name → type. */
const stored = (src: string) => {
  const inner = src.split('\n')[1].match(/^ */)![0];
  return Object.fromEntries([...src.matchAll(/^( *)(?:let|var) (\w+): ([\w?\[\]: ]+?)(?: = .*)?$/gm)].filter((m) => m[1] === inner).map((m) => [m[2], m[3]]));
};

test('widgets and the share sheet: the daemon still sends what their decoders read', () => {
  const t = new Tasks(new Store(':memory:').db);
  const up = t.addUpload({ name: 'shot.png', mime: 'image/png', size: 5, path: (id) => `/u/${id}` }, 10);
  const task = t.create({ repo: '', repoMode: 'none', prompt: 'Make the header look like this\nsecond line', taskClass: 'feature', attachments: t.freeUploads([up.id]) }, 11);
  t.addApproval({ taskId: task.id, vendor: 'codex', summary: 'Run npm install', detail: 'npm install' }, 12);
  const listed = JSON.parse(JSON.stringify({ ...t.search({ limit: 60 }), approvals: t.pendingApprovals() }));

  // SBSnapshot.Tasks.Item in app/Shared/Shared.swift: id and status must be there; the rest may be absent or null.
  const item = stored(body(shared, 'struct Item: Decodable'));
  assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'host', 'id', 'prompt', 'repo', 'status', 'title', 'updatedAt', 'vendor']);
  const row = listed.tasks[0];
  assert.equal(typeof row.id, 'number');
  assert.equal(row.status, 'queued');
  assert.equal(row.prompt.split('\n')[0], 'Make the header look like this');
  for (const k of ['createdAt', 'updatedAt']) assert.equal(typeof row[k], 'number', k);
  for (const k of ['title', 'vendor', 'host']) assert.ok(row[k] == null || typeof row[k] === 'string', k);
  assert.equal(row.attachments[0].id, up.id);

  // SBSnapshot.Tasks.Ask: an approval names its task as task_id.
  const ask = stored(body(shared, 'struct Ask: Decodable'));
  assert.deepEqual(Object.keys(ask).sort(), ['id', 'summary', 'task_id', 'vendor']);
  assert.deepEqual({ id: listed.approvals[0].id, task_id: listed.approvals[0].task_id, vendor: listed.approvals[0].vendor, summary: listed.approvals[0].summary },
    { id: 1, task_id: task.id, vendor: 'codex', summary: 'Run npm install' });

  // The statuses a widget and a Live Activity call live are the ones the app does.
  const live = (src: string) => [...src.match(/static let live: Set<String> = \[([^\]]+)\]/)![1].matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(live(shared), live(read('Switchboard/Models.swift')));
});

test('live activity: a push\'s content-state has exactly status, title, step, startedAt, updatedAt', () => {
  const state = stored(body(shared, 'struct SBActivityState: Codable, Hashable'));
  assert.deepEqual(state, { status: 'String', title: 'String?', step: 'String?', startedAt: 'Double?', updatedAt: 'Double?' });
  assert.match(read('Shared/TaskActivity.swift'), /typealias ContentState = SBActivityState/);
  // The token is registered and withdrawn on the routes the daemon's push feature serves.
  const live = read('Switchboard/LiveActivities.swift');
  assert.match(live, /"\/api\/devices\/activity", \["taskId": task, "token": /);
  assert.match(live, /"\/api\/devices\/activity\/end", \["taskId": id\]/);
  assert.match(read('project.yml'), /NSSupportsLiveActivities: true/);
});

test('app group: the app and both extensions are entitled to the group the code names', () => {
  const group = (os: string) => shared.match(new RegExp(`#${os === 'macOS' ? 'if os\\(macOS\\)' : 'else'}\\s+static let group = "([^"]+)"`))![1];
  assert.equal(group('iOS'), 'group.com.mhan.switchboard');
  assert.match(group('macOS'), /^[A-Z0-9]{10}\.com\.mhan\.switchboard$/);
  const yml = read('project.yml');
  assert.ok(group('macOS').startsWith(yml.match(/DEVELOPMENT_TEAM: (\w+)/)![1] + '.'), 'the Mac group starts with the team id');
  for (const os of ['iOS', 'macOS']) {
    for (const who of ['App', 'Extension']) {
      const e = read(`Entitlements/${who}_${os}.entitlements`);
      const groups = e.match(/<key>com\.apple\.security\.application-groups<\/key>\s*<array>\s*<string>([^<]+)<\/string>\s*<\/array>/);
      assert.equal(groups?.[1], group(os), `${who}_${os}`);
    }
  }
  // A Mac extension only loads sandboxed, and needs the network to reach the daemon. The Mac app itself stays unsandboxed.
  const macExt = read('Entitlements/Extension_macOS.entitlements');
  assert.match(macExt, /<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/);
  assert.match(macExt, /<key>com\.apple\.security\.network\.client<\/key>\s*<true\/>/);
  assert.doesNotMatch(read('Entitlements/App_macOS.entitlements'), /app-sandbox/);
  // Both extensions ride in the app, signed with these files.
  assert.match(yml, /- target: SwitchboardShare_\$\{platform\}/);
  assert.match(yml, /- target: SwitchboardWidgets_\$\{platform\}/);
  assert.ok((yml.match(/CODE_SIGN_ENTITLEMENTS: Entitlements\/Extension_\$\{platform\}\.entitlements/g)?.length ?? 0) >= 2);
  assert.match(yml, /CODE_SIGN_ENTITLEMENTS: Entitlements\/App_\$\{platform\}\.entitlements/);
});

test('share sheet: takes text, links, pictures and files, ten at most, and sends them the way the app does', () => {
  const yml = read('project.yml');
  const rule = yml.slice(yml.indexOf('NSExtensionActivationRule:'), yml.indexOf('SwitchboardWidgets:'));
  assert.match(rule, /NSExtensionActivationSupportsText: true/);
  assert.match(rule, /NSExtensionActivationSupportsWebURLWithMaxCount: 10/);
  assert.match(rule, /NSExtensionActivationSupportsImageWithMaxCount: 10/);
  assert.match(rule, /NSExtensionActivationSupportsFileWithMaxCount: 10/);
  assert.match(yml, /NSExtensionPointIdentifier: com\.apple\.share-services\s+NSExtensionPrincipalClass: ShareViewController/);
  assert.equal(read('Extensions/Share/ShareViewController.swift').match(/@objc\(ShareViewController\)/g)?.length, 2, 'one controller for each platform');
  assert.match(yml, /NSExtensionPointIdentifier: com\.apple\.widgetkit-extension/);
  // Plain http to the tailnet needs the exception in each extension, not only in the app.
  assert.ok((yml.match(/NSAllowsArbitraryLoads: true/g)?.length ?? 0) >= 3);
  // The same limits as the daemon and the app's composer, and the project left for switchboard to pick.
  assert.match(shared, /static let maxUpload = 25 \* 1024 \* 1024/);
  assert.match(shared, /static let maxFiles = 10/);
  assert.match(shared, /\["repo": "auto", "prompt": prompt\]/);
  assert.match(shared, /"\/api\/uploads\?" \+ query/);
  // Everything goes out through one function, which adds the token or the phone's signature.
  assert.match(shared, /SBNet\.send\(/);
  assert.doesNotMatch(shared, /URLSession/);
  assert.match(read('Shared/Door.swift'), /c\.token, forHTTPHeaderField: "x-sb-token"/);
  // Pictures are made smaller by the one ImagePrep the app's own attachments use.
  assert.ok(existsSync(join(app, 'Shared/ImagePrep.swift')));
  assert.doesNotMatch(read('Switchboard/Attachments.swift'), /enum ImagePrep/);
  assert.match(read('Extensions/Share/ShareModel.swift'), /ImagePrep\.ready\(/);
});

test('links: switchboard://task/<id> is what the widgets and the Live Activity open, and the app follows it', () => {
  assert.match(shared, /static func task\(_ id: Int\) -> URL \{ URL\(string: "switchboard:\/\/task\/\\\(id\)"\)! \}/);
  assert.match(read('project.yml'), /CFBundleURLSchemes: \[switchboard\]/);
  assert.match(read('Switchboard/SwitchboardApp.swift'), /\.onOpenURL \{[^\n]*Nav\.shared\.open\(\$0\)/);
  assert.match(read('Extensions/Widgets/TaskLiveActivity.swift'), /SBLink\.task\(attributes\.taskId\)/);
});
