// Runs unmodified `claude -p` with stream-json in and out, on the user's own login.
// Permission prompts come back as control_request/can_use_tool messages and are answered from the phone.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Driver, RunOpts, RunResult } from './types.ts';
import { RATE_LIMIT_RE, SHOWN } from './types.ts';
import { parseRateLimitEvent } from '../readers/claude.ts';
import { withSecs } from '../follow.ts';
import { NO_ONE } from './types.ts';
import { fromClaude, claudeAnswers } from '../control.ts';
import { accountEnv, mcpFile, ownLogin } from '../accounts.ts';
import { MAIN } from '../pace.ts';
import { accessSpawn } from '../access.ts';

// ask mode: Bash runs inside Claude Code's sandbox (writes limited to the worktree, network off) and is
// auto-approved there; edits inside the worktree are auto-accepted; anything else asks the phone.
// auto mode: the same sandbox, but Claude Code's own classifier decides instead of the phone.
// bypass mode: no sandbox and no prompts. plan mode (and reviewers): read-only.
// failIfUnavailable: without it, Claude Code runs commands unsandboxed for the rest of a session whose sandbox won't start.
const SANDBOX = { sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true } };
// The task's outbox is outside the worktree: sandboxed commands may write there too.
const sandboxFor = (o: RunOpts) => (o.writeDirs?.length ? { sandbox: { ...SANDBOX.sandbox, filesystem: { allowWrite: o.writeDirs } } } : SANDBOX);

export function claudeArgs(o: RunOpts): string[] {
  const a = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--model', o.model];
  const mode = o.readOnly ? 'plan' : o.mode ?? 'ask';
  if (o.effort) a.push('--effort', o.effort);
  if (mode === 'plan') a.push('--permission-mode', 'plan', '--permission-prompts', 'none');
  else if (mode === 'bypass') a.push('--dangerously-skip-permissions');
  else a.push('--permission-mode', mode === 'auto' ? 'auto' : 'acceptEdits', '--settings', JSON.stringify(sandboxFor(o)),
    '--permission-prompt-tool', 'stdio', '--permission-prompts', 'host');
  if (o.tools?.allow.length) a.push('--allowedTools', o.tools.allow.join(','));
  // AskUserQuestion is answered through the permission channel, which only ask and auto mode have. Elsewhere
  // (and where there is nobody to ask) the tool is hidden, and the agent asks with a ```question block instead.
  const deny = [...(o.tools?.deny ?? []), ...(o.ask && (mode === 'ask' || mode === 'auto') ? [] : ['AskUserQuestion'])];
  if (deny.length) a.push('--disallowedTools', deny.join(','));
  for (const d of o.addDirs ?? []) a.push('--add-dir', d);
  // Another account's folder has no ~/.claude.json of the user's, so their own MCP servers are handed over.
  if (o.account && o.account !== MAIN && o.billing !== 'api' && existsSync(mcpFile(o.account))) a.push('--mcp-config', mcpFile(o.account));
  if (o.onPartial) a.push('--include-partial-messages'); // text and reasoning as they are written (stream_event lines)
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

/** Follows the stream_event lines of --include-partial-messages: reports the text or reasoning being written,
 *  whole so far, and times each reasoning block. A subagent's words are left out: they are not the answer. */
export function claudePartials(o: Pick<RunOpts, 'onPartial'>, now: () => number = Date.now) {
  let kind: 'text' | 'thinking' | null = null, buf = '', t0 = 0;
  const took: number[] = [];
  return {
    event(d: any) {
      if (d.parent_tool_use_id) return;
      const ev = d.event ?? {};
      if (ev.type === 'content_block_start') {
        const t = ev.content_block?.type;
        kind = t === 'text' || t === 'thinking' ? t : null;
        buf = String((kind === 'text' ? ev.content_block.text : kind === 'thinking' ? ev.content_block.thinking : '') ?? '');
        if (kind === 'thinking') { t0 = now(); o.onPartial?.('thinking', buf || '…'); }
        else if (kind === 'text' && buf) o.onPartial?.('text', buf);
      } else if (ev.type === 'content_block_delta' && kind) {
        const add = kind === 'text' ? (ev.delta?.type === 'text_delta' ? ev.delta.text : '') : (ev.delta?.type === 'thinking_delta' ? ev.delta.thinking : '');
        if (add) { buf += add; o.onPartial?.(kind, buf); }
      } else if (ev.type === 'content_block_stop') {
        if (kind === 'thinking') { took.push((now() - t0) / 1000); o.onPartial?.('thinking', ''); }
        kind = null; buf = '';
      }
    },
    /** Seconds the next finished reasoning block took; 0 when it wasn't seen being written. */
    secs: () => took.shift() ?? 0,
  };
}

/** Asks Claude Code to check in after each tool call, the way the Agent SDK registers its hooks. A message written to
 *  stdin before the check-in is answered reaches the model with that tool's result, inside the same turn.
 *  A run with a connector on also checks in before each connector call, so it stops once another login is signed in. */
export const checkIn = (opening: boolean, connectors: boolean) => ({
  type: 'control_request', request_id: 'sb-init',
  request: { subtype: 'initialize', hooks: {
    ...(opening ? Object.fromEntries(['PostToolUse', 'PostToolUseFailure'].map((h) => [h, [{ hookCallbackIds: ['sb-opening'], timeout: 60 }]])) : {}),
    ...(connectors ? { PreToolUse: [{ matcher: 'mcp__claude_ai_.*', hookCallbackIds: ['sb-login'], timeout: 60 }] } : {}),
  } },
});
const NOT_OWN = "Claude on this machine is not signed in to the user's own account, so this would reach another account's mail, calendar or files. Make no more connector calls; tell the user.";
/** The longest a check-in holds the agent up (a message's files and links are fetched meanwhile); then it goes in at the next one. */
const HOLD_MS = 20000;

export const claudeDriver = (bin = 'claude'): Driver => ({
  vendor: 'claude',
  run: (o) => new Promise<RunResult>((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CLAUDE_CONFIG_DIR; // the account is chosen here, not by whatever started the worker
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    if (o.billing !== 'api') { delete env.ANTHROPIC_API_KEY; Object.assign(env, accountEnv('claude', o.account)); } // subscription runs must not silently bill the API key
    const account = o.billing !== 'api' && o.account ? o.account : MAIN;
    if (!o.tools?.connectors) env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    const p = o.access ? accessSpawn(bin, claudeArgs(o), { cwd: o.cwd, env }) : spawn(bin, claudeArgs(o), { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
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
    const parts = claudePartials(o);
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
            else if (c.type === 'thinking') { if (!d.parent_tool_use_id) { const secs = parts.secs(), said = String(c.thinking ?? '').trim(); if (said || secs >= 5) o.onEvent('thinking', withSecs(said, secs)); } }
            else if (c.type === 'tool_use' && c.name === 'TodoWrite' && claudeTodos(c.input)) o.onEvent('todo', JSON.stringify(claudeTodos(c.input)));
            else if (c.type === 'tool_use') o.onEvent('tool', `${c.name} ${JSON.stringify(c.input).slice(0, 400)}`);
          }
          break;
        case 'stream_event':
          parts.event(d);
          break;
        case 'rate_limit_event': {
          const snaps = parseRateLimitEvent(d, Math.floor(Date.now() / 1000));
          if (snaps.length) o.onQuota?.(snaps.map((s) => ({ ...s, account })));
          if (d.rate_limit_info?.status === 'rejected') o.onEvent('limit', `Claude ${d.rate_limit_info.rateLimitType ?? ''} limit reached`);
          break;
        }
        case 'control_request': {
          const r = d.request ?? {};
          // Between two steps. A subagent's steps are not an opening: the message is for the agent itself.
          if (r.subtype === 'hook_callback' && r.callback_id === 'sb-login') {
            const own = await ownLogin(bin);
            write({ type: 'control_response', response: { subtype: 'success', request_id: d.request_id,
              response: own ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: NOT_OWN } } } });
            break;
          }
          if (r.subtype === 'hook_callback') {
            if (!r.input?.agent_id) await Promise.race([o.onOpening?.().catch(() => {}), new Promise((ok) => setTimeout(ok, HOLD_MS).unref())]);
            write({ type: 'control_response', response: { subtype: 'success', request_id: d.request_id, response: {} } });
            break;
          }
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

    if (o.onOpening || o.tools?.connectors) write(checkIn(!!o.onOpening, !!o.tools?.connectors));
    write({ type: 'user', message: { role: 'user', content: claudeContent(o) } });
    o.onControl?.({ steer: async (text, files) => {
      if (done || final || o.signal?.aborted || !p.stdin.writable) return false;
      write({ type: 'user', message: { role: 'user', content: claudeContent({ prompt: text, files }) } });
      return true;
    } });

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
