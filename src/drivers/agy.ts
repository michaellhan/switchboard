// Runs Antigravity tasks with `agy -p` (headless mode, which Antigravity's terms allow), stream-json out.
// agy has no host-side approval channel in print mode, so ask and auto both run in its auto mode with
// --sandbox; bypass drops the sandbox and approves everything; plan is its read-only plan mode.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Driver, RunOpts, RunResult } from './types.ts';
import { RATE_LIMIT_RE, tryJson } from './types.ts';
import { accessSpawn } from '../access.ts';

export function agyArgs(o: RunOpts): string[] {
  const a = ['-p', o.prompt, '--output-format', 'stream-json', '--model', o.model];
  const mode = o.readOnly ? 'plan' : o.mode ?? 'ask';
  a.push('--mode', mode === 'plan' ? 'plan' : 'auto');
  if (mode === 'bypass') a.push('--dangerously-skip-permissions');
  else if (mode !== 'plan') a.push('--sandbox');
  if (o.schema) a.push('--json-schema', JSON.stringify(o.schema));
  if (o.sessionId) a.push('--conversation', o.sessionId);
  return a;
}

export const agyDriver = (bin = 'agy'): Driver => ({
  vendor: 'agy',
  run: (o) => new Promise<RunResult>((resolve) => {
    if (o.billing === 'api') {
      resolve({ ok: false, rateLimited: false, text: '', sessionId: null, costUsd: 0, error: 'Antigravity API overflow is not set up' });
      return;
    }
    const p = o.access ? accessSpawn(bin, agyArgs(o), { cwd: o.cwd }) : spawn(bin, agyArgs(o), { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    if (o.access) p.stdin?.end();
    let sessionId: string | null = o.sessionId ?? null;
    let final: any = null;
    let lastText = '';
    let stderr = '';
    const timer = setTimeout(() => { p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 10000); }, o.timeoutMs);
    o.signal?.addEventListener('abort', () => { p.kill('SIGINT'); setTimeout(() => p.kill('SIGKILL'), 10000); });
    p.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    createInterface({ input: p.stdout }).on('line', (line) => {
      let d: any;
      try { d = JSON.parse(line); } catch { return; }
      sessionId = d.conversation_id ?? d.conversationId ?? d.session_id ?? sessionId;
      if (d.type === 'result' || d.status) { if (d.type === 'result' || d.response !== undefined) final = d; }
      const text = d.text ?? d.delta ?? d.step?.text ?? d.message ?? '';
      if (typeof text === 'string' && text.trim() && d.type !== 'result') { lastText = text; o.onEvent(d.type === 'step_update' ? 'step' : 'text', text.slice(0, 2000)); }
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      const status = String(final?.status ?? (code === 0 ? 'success' : 'error')).toLowerCase();
      const text = typeof final?.response === 'string' ? final.response : lastText;
      const err = final?.error ? (typeof final.error === 'string' ? final.error : JSON.stringify(final.error)) : '';
      // agy can report failure with exit code 0, so trust the result status, not the exit code.
      const ok = (status === 'success' || status === 'ok' || status === 'completed') && !err && code === 0;
      const blob = `${err}\n${stderr}\n${text}`;
      resolve({
        ok, rateLimited: !ok && RATE_LIMIT_RE.test(blob), text,
        structured: o.schema ? (typeof final?.response === 'object' ? final.response : tryJson(text)) : undefined,
        sessionId, costUsd: 0, error: ok ? undefined : (err || stderr.trim() || `agy exited ${code} (${status})`).slice(0, 2000),
      });
    });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, rateLimited: false, text: '', sessionId, costUsd: 0, error: String(e) }); });
  }),
});
