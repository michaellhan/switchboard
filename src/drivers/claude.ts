// Runs unmodified `claude -p` with stream-json in and out, on the user's own login.
// Permission prompts come back as control_request/can_use_tool messages and are answered from the phone.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Driver, RunOpts, RunResult } from './types.ts';
import { RATE_LIMIT_RE, SHOWN } from './types.ts';
import { parseRateLimitEvent } from '../readers/claude.ts';
import { NO_ONE } from './types.ts';
import { fromClaude, claudeAnswers } from '../control.ts';

// ask mode: Bash runs inside Claude Code's sandbox (writes limited to the worktree, network off) and is
// auto-approved there; edits inside the worktree are auto-accepted; anything else asks the phone.
// auto mode: the same sandbox, but Claude Code's own classifier decides instead of the phone.
// bypass mode: no sandbox and no prompts. plan mode (and reviewers): read-only.
const SANDBOX = { sandbox: { enabled: true, autoAllowBashIfSandboxed: true } };

export function claudeArgs(o: RunOpts): string[] {
  const a = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--model', o.model];
  const mode = o.readOnly ? 'plan' : o.mode ?? 'ask';
  if (o.effort) a.push('--effort', o.effort);
  if (mode === 'plan') a.push('--permission-mode', 'plan', '--permission-prompts', 'none');
  else if (mode === 'bypass') a.push('--dangerously-skip-permissions');
  else a.push('--permission-mode', mode === 'auto' ? 'auto' : 'acceptEdits', '--settings', JSON.stringify(SANDBOX),
    '--permission-prompt-tool', 'stdio', '--permission-prompts', 'host');
  if (o.tools?.allow.length) a.push('--allowedTools', o.tools.allow.join(','));
  // AskUserQuestion is answered through the permission channel, which only ask and auto mode have. Elsewhere
  // (and where there is nobody to ask) the tool is hidden, and the agent asks with a ```question block instead.
  const deny = [...(o.tools?.deny ?? []), ...(o.ask && (mode === 'ask' || mode === 'auto') ? [] : ['AskUserQuestion'])];
  if (deny.length) a.push('--disallowedTools', deny.join(','));
  for (const d of o.addDirs ?? []) a.push('--add-dir', d);
  if (o.schema) a.push('--json-schema', JSON.stringify(o.schema));
  if (o.sessionId) { a.push('--resume', o.sessionId); if (o.fork) a.push('--fork-session'); }
  if (o.billing === 'api') {
    a.push('--bare');
    if (o.budgetUsd) a.push('--max-budget-usd', o.budgetUsd.toFixed(2));
  }
  return a;
}

/** The user's turn: plain text, or text plus the attached images as content blocks. */
export function claudeContent(o: Pick<RunOpts, 'prompt' | 'files'>): string | any[] {
  const blocks: any[] = [];
  for (const f of o.files ?? []) {
    if (!SHOWN.test(f.mime)) continue;
    try { blocks.push({ type: 'image', source: { type: 'base64', media_type: f.mime, data: readFileSync(f.path).toString('base64') } }); } catch {}
  }
  return blocks.length ? [{ type: 'text', text: o.prompt }, ...blocks] : o.prompt;
}

/** Claude's TodoWrite list in switchboard's shape. */
export function claudeTodos(input: any): { text: string; status: string }[] | null {
  if (!Array.isArray(input?.todos)) return null;
  return input.todos.filter((t: any) => t && typeof t.content === 'string').map((t: any) => ({ text: t.content, status: t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending' }));
}

export const claudeDriver = (bin = 'claude'): Driver => ({
  vendor: 'claude',
  run: (o) => new Promise<RunResult>((resolve) => {
    const env = { ...process.env };
    if (o.billing !== 'api') delete env.ANTHROPIC_API_KEY; // subscription runs must not silently bill the API key
    const p = spawn(bin, claudeArgs(o), { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    // A fork gets its own id, so the one it was copied from must not be reported back.
    let sessionId: string | null = o.fork ? null : o.sessionId ?? null;
    let final: any = null;
    let stderr = '';
    let done = false;
    const finish = (r: RunResult) => { if (done) return; done = true; clearTimeout(timer); try { p.stdin.end(); } catch {} resolve(r); };
    const arm = () => setTimeout(() => { p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 10000); }, o.timeoutMs);
    let timer = arm();
    o.signal?.addEventListener('abort', () => { p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 10000); });
    const write = (obj: any) => { try { p.stdin.write(JSON.stringify(obj) + '\n'); } catch {} };
    // The run's clock stops while the user is thinking about a question.
    const waitFor = async <T>(fn: () => Promise<T>): Promise<T> => { clearTimeout(timer); try { return await fn(); } finally { clearTimeout(timer); if (!done) timer = arm(); } };

    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    createInterface({ input: p.stdout }).on('line', async (line) => {
      let d: any;
      try { d = JSON.parse(line); } catch { return; }
      if (d.session_id && !sessionId) sessionId = d.session_id;
      switch (d.type) {
        case 'assistant':
          for (const c of d.message?.content ?? []) {
            if (c.type === 'text' && c.text) o.onEvent('text', c.text);
            else if (c.type === 'tool_use' && c.name === 'TodoWrite' && claudeTodos(c.input)) o.onEvent('todo', JSON.stringify(claudeTodos(c.input)));
            else if (c.type === 'tool_use') o.onEvent('tool', `${c.name} ${JSON.stringify(c.input).slice(0, 400)}`);
          }
          break;
        case 'rate_limit_event': {
          const snaps = parseRateLimitEvent(d, Math.floor(Date.now() / 1000));
          if (snaps.length) o.onQuota?.(snaps);
          if (d.rate_limit_info?.status === 'rejected') o.onEvent('limit', `Claude ${d.rate_limit_info.rateLimitType ?? ''} limit reached`);
          break;
        }
        case 'control_request': {
          const r = d.request ?? {};
          if (r.subtype !== 'can_use_tool') {
            write({ type: 'control_response', response: { subtype: 'success', request_id: d.request_id, response: {} } });
            break;
          }
          if (r.tool_name === 'AskUserQuestion') {
            const qs = fromClaude(r.input);
            const got = o.ask && qs ? await waitFor(() => o.ask!(qs)).catch(() => ({ note: NO_ONE })) : { note: NO_ONE };
            write({
              type: 'control_response',
              response: {
                subtype: 'success', request_id: d.request_id,
                response: 'answers' in got ? { behavior: 'allow', updatedInput: { ...(r.input ?? {}), answers: claudeAnswers(r.input, qs!, got.answers) } } : { behavior: 'deny', message: got.note },
              },
            });
            break;
          }
          const summary = `${r.display_name ?? r.tool_name}: ${r.description ?? ''}`.trim();
          const detail = JSON.stringify(r.input ?? {}, null, 2);
          o.onEvent('approval', summary);
          const ok = await o.approve(summary, detail).catch(() => false);
          o.onEvent('approval', `${ok ? 'allowed' : 'denied'}: ${summary}`);
          write({
            type: 'control_response',
            response: {
              subtype: 'success', request_id: d.request_id,
              response: ok ? { behavior: 'allow', updatedInput: r.input ?? {} } : { behavior: 'deny', message: 'Denied from switchboard. Find another way or explain what you need.' },
            },
          });
          break;
        }
        case 'result':
          final = d;
          try { p.stdin.end(); } catch {}
          break;
      }
    });

    write({ type: 'user', message: { role: 'user', content: claudeContent(o) } });

    p.on('close', (code) => {
      const text = final?.result ?? '';
      const isErr = !final || final.is_error || final.subtype !== 'success';
      const blob = `${text}\n${stderr}`;
      finish({
        ok: !isErr,
        rateLimited: isErr && RATE_LIMIT_RE.test(blob),
        text,
        structured: final?.structured_output,
        sessionId: final?.session_id ?? sessionId,
        costUsd: o.billing === 'api' ? Number(final?.total_cost_usd ?? 0) : 0,
        tokens: final?.usage ? { in: (final.usage.input_tokens ?? 0) + (final.usage.cache_creation_input_tokens ?? 0), out: final.usage.output_tokens ?? 0 } : undefined,
        error: isErr ? (text || stderr.trim() || `claude exited ${code}`).slice(0, 2000) : undefined,
      });
    });
    p.on('error', (e) => finish({ ok: false, rateLimited: false, text: '', sessionId, costUsd: 0, error: String(e) }));
  }),
});
