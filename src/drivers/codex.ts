// Runs Codex tasks as app-server threads: workspace-write sandbox (network off), approvals on request,
// which arrive as server requests and are answered from the phone.
import type { Driver, RunOpts, RunResult } from './types.ts';
import { RATE_LIMIT_RE, tryJson } from './types.ts';
import type { CodexClient } from '../readers/codex.ts';
import { costUsd, type Price } from '../extra.ts';

// provider: run on one of the extra model providers (src/extra.ts) instead of the ChatGPT subscription.
export interface CodexOpts { vendor?: string; provider?: string; price?: (model: string) => Price | undefined }

export const codexDriver = (client: CodexClient, x: CodexOpts = {}): Driver => ({
  vendor: x.vendor ?? 'codex',
  async run(o: RunOpts): Promise<RunResult> {
    if (o.billing === 'api' && !x.provider) {
      return { ok: false, rateLimited: false, text: '', sessionId: null, costUsd: 0, error: 'Codex API overflow is not set up (Claude handles overflow)' };
    }
    let threadId = o.sessionId ?? null;
    const policy = o.readOnly ? 'never' : 'on-request';
    const sandbox = o.readOnly ? 'read-only' : 'workspace-write';
    const prov = x.provider ? { modelProvider: x.provider } : {};
    try {
      if (threadId) {
        await client.request('thread/resume', { threadId, cwd: o.cwd, ...prov }).catch(() => { threadId = null; });
      }
      if (!threadId) {
        const res = await client.request('thread/start', { cwd: o.cwd, model: o.model, sandbox, approvalPolicy: policy, serviceName: 'switchboard', ...prov });
        threadId = res?.thread?.id ?? res?.threadId ?? null;
        if (!threadId) throw new Error('thread/start returned no thread id');
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      return { ok: false, rateLimited: RATE_LIMIT_RE.test(msg), text: '', sessionId: threadId, costUsd: 0, error: msg };
    }

    return new Promise<RunResult>((resolve) => {
      let lastMessage = '';
      let done = false;
      let inTok = 0, outTok = 0;
      const cost = () => costUsd(x.price?.(o.model), inTok, outTok);
      const tid = threadId!;
      const finish = (r: RunResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.listeners.delete(listener);
        client.requestHandlers.delete(tid);
        resolve({ ...r, costUsd: cost() });
      };
      let turnId: string | null = null;
      const timer = setTimeout(() => {
        if (turnId) client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
        finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: 'timed out' });
      }, o.timeoutMs);
      o.signal?.addEventListener('abort', () => {
        if (turnId) client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
        finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: 'cancelled' });
      });

      const listener = (method: string, params: any) => {
        if (method === 'app-server/exited') {
          finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: 'codex app-server exited' });
          return;
        }
        if (params?.threadId !== tid) return;
        if (method === 'thread/tokenUsage/updated') {
          if (!turnId || params.turnId !== turnId) return; // a resumed thread replays its previous turn's usage
          const u = params.tokenUsage?.last ?? {};
          inTok += u.inputTokens ?? 0; outTok += u.outputTokens ?? 0;
          if (x.provider && o.budgetUsd && cost() > o.budgetUsd) {
            if (turnId) client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
            finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: `stopped: this task reached its $${o.budgetUsd.toFixed(2)} budget` });
          }
          return;
        }
        if (method === 'item/completed') {
          const it = params.item ?? {};
          if (it.type === 'agentMessage' && it.text) { lastMessage = it.text; o.onEvent('text', it.text); }
          else if (it.type === 'commandExecution') o.onEvent('tool', `$ ${it.command} → exit ${it.exitCode ?? '?'}`);
          else if (it.type === 'fileChange') o.onEvent('tool', `edit ${(it.changes ?? []).map((c: any) => c.path).join(', ')}`.slice(0, 400));
        } else if (method === 'error') {
          o.onEvent('error', JSON.stringify(params).slice(0, 500));
        } else if (method === 'turn/completed') {
          const t = params.turn ?? {};
          const err = t.error ? `${t.error.message ?? ''} ${JSON.stringify(t.error.codexErrorInfo ?? '')}` : '';
          const ok = t.status === 'completed' && !t.error;
          finish({
            ok, rateLimited: !ok && RATE_LIMIT_RE.test(err), text: lastMessage,
            structured: o.schema ? tryJson(lastMessage) : undefined,
            sessionId: tid, costUsd: 0, error: ok ? undefined : (err || `turn ${t.status}`).trim().slice(0, 2000),
          });
        }
      };
      client.listeners.add(listener);
      client.requestHandlers.set(tid, async (method, params) => {
        if (method === 'item/commandExecution/requestApproval') {
          const cmd = Array.isArray(params.command) ? params.command.join(' ') : String(params.command ?? '');
          o.onEvent('approval', `asking: ${cmd}`.slice(0, 400));
          const ok = await o.approve(`Run: ${cmd}`.slice(0, 300), `${params.reason ?? ''}\ncwd: ${params.cwd ?? o.cwd}\n${cmd}`);
          o.onEvent('approval', `${ok ? 'allowed' : 'denied'}: ${cmd}`.slice(0, 400));
          return { decision: ok ? 'accept' : 'decline' };
        }
        if (method === 'item/fileChange/requestApproval') {
          const ok = await o.approve(`Edit files${params.grantRoot ? ` under ${params.grantRoot}` : ''}`, params.reason ?? '');
          return { decision: ok ? 'accept' : 'decline' };
        }
        if (method === 'item/permissions/requestApproval') {
          const ok = await o.approve('Grant extra permissions', JSON.stringify(params).slice(0, 2000));
          return { decision: ok ? 'accept' : 'decline' };
        }
        return { decision: 'decline' };
      });

      const turn: any = { threadId: tid, input: [{ type: 'text', text: o.prompt }], model: o.model };
      if (o.schema) turn.outputSchema = o.schema;
      client.request('turn/start', turn).then(
        (r) => { turnId = r?.turn?.id ?? null; },
        (e) => finish({ ok: false, rateLimited: RATE_LIMIT_RE.test(String(e)), text: '', sessionId: tid, costUsd: 0, error: String(e?.message ?? e) }),
      );
    });
  },
});
