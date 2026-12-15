// Runs Codex tasks as app-server threads. ask mode: workspace-write sandbox (network off), approvals on
// request, which arrive as server requests and are answered from the phone. auto: the same sandbox, with
// Codex's own reviewer answering instead of the phone. bypass: no sandbox, never asks. plan: read-only.
// A turn can be steered while it runs (turn/steer), and a thread can be forked for a side chat.
import type { Driver, RunOpts, RunResult, SentFile } from './types.ts';
import { RATE_LIMIT_RE, SHOWN, tryJson } from './types.ts';
import type { CodexClient } from '../readers/codex.ts';
import { costUsd, type Price } from '../extra.ts';
import type { Mode } from '../session.ts';
import { withSecs } from '../follow.ts';
import { NO_ONE } from './types.ts';
import { fromCodex, codexAnswers } from '../control.ts';

/** How each mode maps to Codex's sandbox and approval settings. An extra provider has no reviewer of its own,
 *  so auto there stays in the sandbox and never asks. */
export function codexPolicy(mode: Mode, provider = false) {
  switch (mode) {
    case 'plan': return { sandbox: 'read-only', approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } };
    case 'bypass': return { sandbox: 'danger-full-access', approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } };
    case 'auto': return provider
      ? { sandbox: 'workspace-write', approvalPolicy: 'never', sandboxPolicy: { type: 'workspaceWrite' } }
      : { sandbox: 'workspace-write', approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' }, approvalsReviewer: 'auto_review' };
    default: return { sandbox: 'workspace-write', approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' }, approvalsReviewer: 'user' };
  }
}

/** A turn's input: the text, then the attached images by path. An extra provider's model may not take images,
 *  so there they stay as paths named in the text. */
export function codexInput(text: string, files: SentFile[] | undefined, provider = false): any[] {
  const images = provider ? [] : (files ?? []).filter((f) => SHOWN.test(f.mime));
  return [{ type: 'text', text, text_elements: [] }, ...images.map((f) => ({ type: 'localImage', path: f.path }))];
}

/** The workspace-write sandbox with more folders to write in (the task's outbox). The other fields are the defaults. */
export const codexWritable = (dirs: string[]) => ({ type: 'workspaceWrite', writableRoots: dirs, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });

/** A finished reasoning item as a "thinking" log line: its summary (or its text, when the model gives that
 *  instead), with how long it took. Codex often gives neither; then only a long think is worth a line. */
export function codexReasoning(it: any, since?: number, now = Date.now()): string | null {
  const list = (x: any) => (Array.isArray(x) ? x.filter((p) => typeof p === 'string' && p.trim()) : []);
  const text = (list(it?.summary).length ? list(it.summary) : list(it?.content)).join('\n\n').trim();
  const secs = it?.startedAtMs && it?.completedAtMs ? (it.completedAtMs - it.startedAtMs) / 1000 : since ? (now - since) / 1000 : 0;
  return text || secs >= 5 ? withSecs(text, secs) : null;
}

// provider: run on one of the extra model providers (src/extra.ts) instead of the ChatGPT subscription.
export interface CodexOpts { vendor?: string; provider?: string; price?: (model: string) => Price | undefined }

export const codexDriver = (client: CodexClient, x: CodexOpts = {}): Driver => ({
  vendor: x.vendor ?? 'codex',
  async run(o: RunOpts): Promise<RunResult> {
    if (o.billing === 'api' && !x.provider) {
      return { ok: false, rateLimited: false, text: '', sessionId: null, costUsd: 0, error: 'Codex API overflow is not set up (Claude handles overflow)' };
    }
    let threadId = o.sessionId ?? null;
    const pol = codexPolicy(o.readOnly ? 'plan' : o.mode ?? 'ask', !!x.provider);
    const start = { sandbox: pol.sandbox, approvalPolicy: pol.approvalPolicy, ...(pol.approvalsReviewer ? { approvalsReviewer: pol.approvalsReviewer } : {}) };
    const prov = x.provider ? { modelProvider: x.provider } : {};
    try {
      if (threadId && o.fork) {
        const res = await client.request('thread/fork', { threadId, cwd: o.cwd, ...start, ...prov });
        threadId = res?.thread?.id ?? res?.threadId ?? null;
        if (!threadId) throw new Error('thread/fork returned no thread id');
      } else if (threadId) {
        await client.request('thread/resume', { threadId, cwd: o.cwd, ...start, ...prov }).catch(() => { threadId = null; });
      }
      if (!threadId) {
        const res = await client.request('thread/start', { cwd: o.cwd, model: o.model, ...start, serviceName: 'switchboard', ...prov });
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
      let inTok = 0, outTok = 0, cachedTok = 0;
      const cost = () => costUsd(x.price?.(o.model), inTok, outTok);
      const tid = threadId!;
      const finish = (r: RunResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        client.listeners.delete(listener);
        client.requestHandlers.delete(tid);
        resolve({ ...r, costUsd: cost(), tokens: { in: Math.max(0, inTok - cachedTok), out: outTok } });
      };
      let turnId: string | null = null;
      // The message being written (item/agentMessage/delta), and when each reasoning item began.
      let writing = { id: '', text: '' };
      const thinkingSince = new Map<string, number>();
      const arm = () => setTimeout(() => {
        if (turnId) client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
        finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: 'timed out' });
      }, o.timeoutMs);
      let timer = arm();
      // The run's clock stops while the user is thinking about a question.
      const waitFor = async <T>(fn: () => Promise<T>): Promise<T> => { clearTimeout(timer); try { return await fn(); } finally { clearTimeout(timer); if (!done) timer = arm(); } };
      // Stopped from outside (cancel, or the user redirecting the turn): wait for Codex to report the turn
      // over, so its last event can't be mistaken for the end of the next turn on this thread.
      o.signal?.addEventListener('abort', () => {
        const stopped = () => finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: 'cancelled' });
        if (!turnId) { stopped(); return; }
        client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
        setTimeout(stopped, 8000);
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
          inTok += u.inputTokens ?? 0; outTok += u.outputTokens ?? 0; cachedTok += u.cachedInputTokens ?? 0;
          if (x.provider && o.budgetUsd && cost() > o.budgetUsd) {
            if (turnId) client.request('turn/interrupt', { threadId: tid, turnId }).catch(() => {});
            finish({ ok: false, rateLimited: false, text: lastMessage, sessionId: tid, costUsd: 0, error: `stopped: this task reached its $${o.budgetUsd.toFixed(2)} budget` });
          }
          return;
        }
        if (method === 'item/agentMessage/delta') {
          if (!o.onPartial || typeof params.delta !== 'string') return;
          writing = params.itemId === writing.id ? { id: writing.id, text: writing.text + params.delta } : { id: params.itemId, text: params.delta };
          o.onPartial('text', writing.text);
          return;
        }
        if (method === 'item/started' && params.item?.type === 'reasoning') { thinkingSince.set(params.item.id, Date.now()); o.onPartial?.('thinking', '…'); return; }
        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') { o.onPartial?.('thinking', '…'); return; }
        if (method === 'item/completed') {
          const it = params.item ?? {};
          if (it.type === 'agentMessage' && it.text) { lastMessage = it.text; o.onEvent('text', it.text); }
          else if (it.type === 'reasoning') {
            const r = codexReasoning(it, thinkingSince.get(it.id));
            thinkingSince.delete(it.id);
            o.onPartial?.('thinking', '');
            if (r) o.onEvent('thinking', r);
          }
          else if (it.type === 'commandExecution') o.onEvent('tool', `$ ${it.command} → exit ${it.exitCode ?? '?'}`);
          else if (it.type === 'fileChange') o.onEvent('tool', `edit ${(it.changes ?? []).map((c: any) => c.path).join(', ')}`.slice(0, 400));
          if (!['agentMessage', 'reasoning', 'userMessage'].includes(it.type)) o.onOpening?.().catch(() => {}); // a step ended
        } else if (method === 'turn/plan/updated') {
          const plan = (params.plan ?? []).filter((x: any) => x && typeof x.step === 'string').map((x: any) => ({ text: x.step, status: x.status === 'completed' ? 'completed' : x.status === 'inProgress' ? 'in_progress' : 'pending' }));
          if (plan.length) o.onEvent('todo', JSON.stringify(plan));
        } else if (method === 'error') {
          o.onEvent('error', JSON.stringify(params).slice(0, 500));
        } else if (method === 'turn/completed') {
          const t = params.turn ?? {};
          if (turnId && t.id && t.id !== turnId) return; // an earlier turn on this thread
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
        // The model's request_user_input tool: a question for the user, answered by tapping a card.
        if (method === 'item/tool/requestUserInput') {
          const qs = fromCodex(params);
          if (!o.ask || !qs) return codexAnswers(params, null, null, NO_ONE);
          const got = await waitFor(() => o.ask!(qs)).catch(() => ({ note: NO_ONE }));
          return 'answers' in got ? codexAnswers(params, qs, got.answers) : codexAnswers(params, qs, null, got.note);
        }
        if (method === 'item/permissions/requestApproval') {
          const ok = await o.approve('Grant extra permissions', JSON.stringify(params).slice(0, 2000));
          return { decision: ok ? 'accept' : 'decline' };
        }
        return { decision: 'decline' };
      });

      // The mode is set per turn too, so a thread started in one mode can carry on in another.
      const turn: any = { threadId: tid, input: codexInput(o.prompt, o.files, !!x.provider), model: o.model, approvalPolicy: pol.approvalPolicy, sandboxPolicy: pol.sandboxPolicy };
      if (pol.approvalsReviewer) turn.approvalsReviewer = pol.approvalsReviewer;
      if (o.writeDirs?.length && pol.sandboxPolicy.type === 'workspaceWrite') turn.sandboxPolicy = codexWritable(o.writeDirs);
      if (o.schema) turn.outputSchema = o.schema;
      // The subscription's models take an effort for this turn and the ones after it; an extra provider's may not.
      if (o.effort && !x.provider) turn.effort = o.effort;
      client.request('turn/start', turn).then(
        (r) => {
          turnId = r?.turn?.id ?? null;
          if (turnId) o.onControl?.({
            steer: (text, files) => done ? Promise.resolve(false) : client.request('turn/steer', { threadId: tid, expectedTurnId: turnId, input: codexInput(text, files, !!x.provider) }).then(() => true, () => false),
          });
        },
        (e) => finish({ ok: false, rateLimited: RATE_LIMIT_RE.test(String(e)), text: '', sessionId: tid, costUsd: 0, error: String(e?.message ?? e) }),
      );
    });
  },
});
