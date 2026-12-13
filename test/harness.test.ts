// Attachments, the task list (search, pin, archive, delete), diffs, usage, to-dos and saved prompts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks, diffFiles } from '../src/tasks.ts';
import { withAtts, splitAtts, attachNote } from '../src/session.ts';
import { matchFiles } from '../src/repos.ts';
import { claudeContent, claudeTodos } from '../src/drivers/claude.ts';
import { codexInput } from '../src/drivers/codex.ts';

const fresh = () => new Tasks(new Store(':memory:').db);
const mk = (t: Tasks, prompt: string, at: number) => t.create({ repo: '', repoMode: 'none', prompt, taskClass: 'feature' }, at);

test('attachments: ride on a user line and come back off it', () => {
  const atts = [{ id: 3, name: 'shot "1".png', mime: 'image/png', size: 12 }];
  const line = withAtts('look\nat this', atts);
  assert.deepEqual(splitAtts(line), { text: 'look\nat this', attachments: atts });
  assert.equal(withAtts('plain', []), 'plain');
  assert.deepEqual(splitAtts('plain'), { text: 'plain', attachments: [] });
  assert.deepEqual(splitAtts('x\n<attachments>[oops</attachments>'), { text: 'x\n<attachments>[oops</attachments>', attachments: [] });
  assert.equal(attachNote([]), '');
  assert.match(attachNote([{ path: '/a/b.pdf', mime: 'application/pdf' }]), /attached a file[\s\S]*- \/a\/b\.pdf \(application\/pdf\)/);
});

test('uploads: one task owns each, a fork cannot take them, delete returns them', () => {
  const t = fresh();
  const up = (name: string, at = 10) => t.addUpload({ name, mime: 'image/png', size: 5, path: (id) => `/u/${id}` }, at);
  const a = up('a.png'), b = up('b.png');
  assert.equal(a.path, `/u/${a.id}`);
  const free = t.freeUploads([a.id, b.id, 999, 'x']);
  assert.deepEqual(free.map((x) => x.name), ['a.png', 'b.png']);
  const task = t.create({ repo: '', repoMode: 'none', prompt: 'x', taskClass: 'feature', attachments: [free[0]] }, 11);
  t.claimUploads([free[0]], task.id);
  assert.deepEqual(task.attachments.map((x) => x.id), [a.id]);
  assert.deepEqual(t.freeUploads([a.id, b.id]).map((x) => x.id), [b.id]); // a is taken
  assert.deepEqual(t.freeUploads([a.id], task.id).map((x) => x.id), [a.id]); // its own task may name it again
  const m = t.addMessage(task.id, 'queue', 'and this', 12, t.freeUploads([b.id]));
  assert.deepEqual(m.attachments.map((x) => x.id), [b.id]);
  assert.deepEqual(t.freeUploads([b.id]), []);
  const c = up('c.png', 20);
  assert.deepEqual(t.staleUploads(20 + 86400 + 1).map((x) => x.id), [c.id]); // only the one no task claimed
  assert.equal(t.freeUploads([c.id, c.id]).length, 1); // named twice, sent once
  assert.equal(t.freeUploads(Array.from({ length: 12 }, (_, i) => up(`n${i}.png`).id)).length, 10); // ten at most
  assert.deepEqual(t.remove(task.id).map((x) => x.id).sort(), [a.id, b.id]);
  assert.equal(t.get(task.id), null);
  assert.equal(t.upload(a.id), null);
});

test('task list: search, pin, archive, paging', () => {
  const t = fresh();
  const a = mk(t, 'fix the login page', 100), b = mk(t, 'add a logo', 200), c = mk(t, 'write docs', 300);
  t.update(a.id, { title: 'Sign-in bug', pinned: true }, 301);
  t.update(c.id, { archived: true }, 302);
  assert.deepEqual(t.search({}).tasks.map((x) => x.id).sort(), [a.id, b.id]);
  assert.equal(t.get(a.id)!.pinned, true);
  assert.equal(t.get(a.id)!.title, 'Sign-in bug');
  assert.deepEqual(t.search({ q: 'sign-in' }).tasks.map((x) => x.id), [a.id]); // by title
  assert.deepEqual(t.search({ q: 'LOGIN' }).tasks.map((x) => x.id), [a.id]); // by prompt, any case
  assert.deepEqual(t.search({ q: 'docs' }).tasks, []);
  assert.deepEqual(t.search({ q: 'docs', archived: true }).tasks.map((x) => x.id), [c.id]);
  for (let i = 0; i < 5; i++) mk(t, `filler ${i}`, 400 + i);
  const page = t.search({ limit: 3 });
  assert.equal(page.more, true);
  assert.ok(page.tasks.some((x) => x.id === a.id), 'a pinned task is on the first page however old');
  assert.equal(t.search({ limit: 200 }).more, false);
});

test('diff: counted per file, kept after the worktree is gone', () => {
  const text = [
    'diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', ' keep', '-old', '+new', '+more',
    'diff --git a/n.txt b/n.txt', 'new file mode 100644', '--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1 @@', '+hi',
    'diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    'diff --git a/x.md b/y.md', 'similarity index 100%', 'rename from x.md', 'rename to y.md',
  ].join('\n');
  assert.deepEqual(diffFiles(text), [
    { path: 'src/a.ts', adds: 2, dels: 1, status: 'modified' },
    { path: 'n.txt', adds: 1, dels: 0, status: 'added' },
    { path: 'gone.txt', adds: 0, dels: 1, status: 'deleted' },
    { path: 'y.md', adds: 0, dels: 0, status: 'renamed' },
  ]);
  assert.deepEqual(diffFiles(''), []);
  const t = fresh(), task = mk(t, 'x', 1);
  assert.equal(t.diff(task.id), null);
  assert.deepEqual(t.setDiff(task.id, text, 5), { files: 4, adds: 3, dels: 2 });
  assert.deepEqual(t.get(task.id)!.diffStat, { files: 4, adds: 3, dels: 2 });
  t.setDiff(task.id, '', 6);
  assert.deepEqual({ ...t.diff(task.id) }, { at: 6, text: '' });
});

test('usage adds up, to-dos show the latest list and stay out of the log, prompts save by name', () => {
  const t = fresh(), task = mk(t, 'x', 1);
  assert.equal(t.get(task.id)!.usage, null);
  t.addUsage(task.id, { secs: 10, tokensIn: 100, tokensOut: 20 });
  t.addUsage(task.id, { secs: 5, tokensIn: 1, tokensOut: 2, usd: 0.25 });
  t.addUsage(task.id, { secs: -4, tokensIn: Number.NaN as any });
  assert.deepEqual(t.get(task.id)!.usage, { secs: 15, tokensIn: 101, tokensOut: 22, usd: 0.25 });

  assert.equal(t.todos(task.id), null);
  t.addEvent(task.id, 'todo', JSON.stringify([{ text: 'a', status: 'pending' }]), 2);
  t.addEvent(task.id, 'status', 'working', 3);
  t.addEvent(task.id, 'todo', JSON.stringify([{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }]), 4);
  assert.deepEqual(t.todos(task.id), [{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }]);
  assert.deepEqual(t.events(task.id).map((e) => e.kind), ['status']);

  const p = t.savePrompt('review', 'Review it', 1);
  assert.equal(t.savePrompt('review', 'Review the last change', 2).id, p.id);
  t.savePrompt('Deploy', 'Ship it', 3);
  assert.deepEqual(t.prompts().map((x) => [x.name, x.text]), [['Deploy', 'Ship it'], ['review', 'Review the last change']]);
  assert.equal(t.dropPrompt(p.id), true);
  assert.equal(t.dropPrompt(p.id), false);
});

test('@file: name matches before path matches before loose ones', () => {
  const files = ['src/worker.ts', 'src/drivers/work.ts', 'docs/working-notes.md', 'web/index.html', 'src/wxoxrxk.ts'];
  assert.deepEqual(matchFiles(files, 'work'), ['src/worker.ts', 'src/drivers/work.ts', 'docs/working-notes.md', 'src/wxoxrxk.ts']);
  assert.deepEqual(matchFiles(files, 'drivers'), ['src/drivers/work.ts']);
  assert.deepEqual(matchFiles(files, 'INDEX'), ['web/index.html']);
  assert.deepEqual(matchFiles(files, '', 2), files.slice(0, 2));
  assert.deepEqual(matchFiles(files, 'zzz'), []);
});

test('drivers: images go to the model, other files stay as paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-att-'));
  try {
    const png = join(dir, 'a.png'), pdf = join(dir, 'b.pdf');
    writeFileSync(png, 'PNG'); writeFileSync(pdf, 'PDF');
    const files = [{ path: png, name: 'a.png', mime: 'image/png' }, { path: pdf, name: 'b.pdf', mime: 'application/pdf' }, { path: join(dir, 'missing.png'), name: 'm.png', mime: 'image/png' }];
    assert.equal(claudeContent({ prompt: 'hi' }), 'hi');
    assert.equal(claudeContent({ prompt: 'hi', files: [files[1]] }), 'hi');
    assert.deepEqual(claudeContent({ prompt: 'hi', files }), [
      { type: 'text', text: 'hi' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('PNG').toString('base64') } },
    ]);
    assert.deepEqual(codexInput('hi', files.slice(0, 2)), [{ type: 'text', text: 'hi', text_elements: [] }, { type: 'localImage', path: png }]);
    assert.deepEqual(codexInput('hi', files, true), [{ type: 'text', text: 'hi', text_elements: [] }]); // an extra provider gets text only
    assert.deepEqual(codexInput('hi', undefined), [{ type: 'text', text: 'hi', text_elements: [] }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('claude to-dos: TodoWrite in switchboard\'s shape', () => {
  assert.equal(claudeTodos({}), null);
  assert.deepEqual(claudeTodos({ todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'odd' }, { nope: 1 }] }),
    [{ text: 'a', status: 'completed' }, { text: 'b', status: 'in_progress' }, { text: 'c', status: 'pending' }]);
});
