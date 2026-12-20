// Feature modules: each adds its own tables, routes and timers without touching the daemon's core.
// To add one: write src/features/<name>.ts exporting a Feature, import it here and add it to FEATURES.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Switch } from '../switch.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { Tasks, Task } from '../tasks.ts';
import type { Store } from '../store.ts';
import type { Vendor, VendorVerdict } from '../pace.ts';
import { pushFeature } from './push.ts';
import { input } from './input.ts';
import { follow } from './follow.ts';
import { automation } from './automation.ts';
import { control } from './control.ts';
import { insight } from './insight.ts';
import { multi } from './multi.ts';
import { where } from './where.ts';
import { accounts } from './accounts.ts';
import { gateFeature } from './gate.ts';
import { dictate } from './dictate.ts';
import { devicesFeature } from './devices.ts';

/** What the daemon hands a feature. */
export interface Ctx {
  db: DatabaseSync;
  tasks: Tasks;
  store: Store;
  /** Seconds since the epoch. */
  now(): number;
  /** The repo checkout, the data folder (~/.switchboard) and ~/projects. */
  root: string;
  data: string;
  projects: string;
  routing(): any;
  repos(): any;
  send(res: ServerResponse, code: number, body: any, type?: string): void;
  /** The request body as JSON ({} when empty); throws on bad JSON or an oversized body. */
  json(req: IncomingMessage): Promise<any>;
  bytes(req: IncomingMessage, limit: number): Promise<Buffer>;
  /** Phone push through ntfy when it is set up (other features may add their own channels by listening to hooks). */
  notify(title: string, body: string): void;
  /** Queue a task the way POST /api/tasks does (repo, prompt, class?, vendor?, mode?, ...). Returns the task or throws. */
  submit(body: Record<string, unknown>): Promise<Task>;
  /** A vendor's quota verdict now, over the accounts the workers are signed in to (its best account's). */
  verdict?(vendor: Vendor): VendorVerdict;
  /** Put a task on another agent, model or login from its next turn on; null when done, else why it can't be. */
  switchTo?(task: Task, to: Switch): string | null;
}

export interface Feature {
  name: string;
  /** Once at start: create tables, load state. */
  init?(ctx: Ctx): void;
  /** A request nothing in the core answered. Return true when handled. Needs the token unless open() says otherwise. */
  handle?(ctx: Ctx, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
  /** Paths this feature serves without the token (a public share page, say). */
  open?(method: string, path: string): boolean;
  /** Every minute. */
  tick?(ctx: Ctx): void | Promise<void>;
  /** A task's status changed (after it is stored). */
  onStatus?(ctx: Ctx, task: Task, from: string): void;
  /** A task was just queued from this request body (POST /api/tasks, or { fork: id } for "run again"). */
  onSubmit?(ctx: Ctx, task: Task, body: Record<string, any>): void;
  /** A queued task is about to go to a worker: may change the decision's pick (the model, say) and put extra
   *  fields for the worker into `more` (they travel in the plan). */
  onPlan?(ctx: Ctx, task: Task, decision: any, more: Record<string, unknown>, worker: any): void;
  /** A worker's heartbeat: extra fields for the answer to that host (commands that need no free slot). */
  onHeartbeat?(ctx: Ctx, host: string, body: any): Record<string, unknown> | void;
  /** An agent asked for an approval. */
  onApproval?(ctx: Ctx, approval: { id: number; taskId: number; summary: string }, task: Task): void;
  /** A worker checked in: `body` is what it sent, `reply` what it gets back (a feature may add to it). */
  onCheckin?(ctx: Ctx, body: any, reply: Record<string, any>): void;
}

export const FEATURES: Feature[] = [
  pushFeature,
  input,
  follow,
  automation,
  control,
  insight,
  multi,
  where,
  accounts,
  dictate,
  devicesFeature,
  gateFeature,
];

/** Run a hook on every feature; one feature's failure never stops the daemon or the others. */
export function each(fn: (f: Feature) => unknown) {
  for (const f of FEATURES) {
    try { const r = fn(f); if (r && typeof (r as any).catch === 'function') (r as Promise<unknown>).catch((e) => console.error(`${f.name}:`, e)); } catch (e) { console.error(`${f.name}:`, e); }
  }
}
