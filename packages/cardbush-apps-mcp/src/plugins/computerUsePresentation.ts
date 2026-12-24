import { WaitPulse } from './computerUseWait.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { computerUsePresentationNative } from './computerUsePresentationNative.js';
import { ComputerUseFailure, computerUseFailure } from './computerUseErrors.js';
import { prepareComputerUseNativeExecutable } from './computerUseNativeCode.js';
import { computerUseUserIdleMs } from './computerUseTakeover.js';
import { uiText, resolveUiLanguage } from '@cardbush/platform/i18n';

export function prepareComputerUsePresentation(directory?: string): Promise<string> {
  return prepareComputerUseNativeExecutable(computerUsePresentationNative, ['System.Windows.Forms', 'System.Drawing', 'System.Web.Extensions'], directory);
}

export function computerUseControlLabels(language?: string) {
  const t = uiText(resolveUiLanguage(language));
  const label = (status: string) => ({ status, accessible: t('computerUse.control.accessible', { status }) });
  return {
    active: label(t('computerUse.control.active')), idle: label(t('computerUse.control.idle')),
    paused: label(t('computerUse.control.paused')), waiting: label(t('computerUse.control.waiting')),
    stop: t('computerUse.control.stop'),
  };
}

export type ComputerUseNotice = { kind: string; scope?: string; reason?: string; id?: number; error?: string; paused?: boolean; target_hwnd?: number; foreground_hwnd?: number; retry_after_ms?: number; user_idle_ms?: number; foreground_granted?: boolean; grant_error?: number; activation?: Record<string, unknown> };
type Notice = ComputerUseNotice;

export function computerUseNoticeFailure(notice: Notice): ComputerUseFailure {
  const details = { source: notice.reason ?? notice.kind, ...(notice.target_hwnd ? { target_hwnd: notice.target_hwnd } : {}), ...(notice.foreground_hwnd ? { foreground_hwnd: notice.foreground_hwnd } : {}) };
  if (notice.kind === 'paused') return new ComputerUseFailure('user_takeover', 'Computer Use yielded to user input. Observe again after 1 second without user input.', 'not_dispatched', {
    ...details, user_idle_ms: computerUseUserIdleMs, retry_after_ms: Math.max(0, Math.min(computerUseUserIdleMs, notice.retry_after_ms ?? computerUseUserIdleMs)),
  });
  if (notice.kind === 'context_changed') return new ComputerUseFailure('window_changed', notice.reason === 'control_bar_overlap'
    ? 'The control bar covered the target. Input stopped. Observe again before continuing.'
    : 'The foreground window changed. Remaining input stopped; inspect the new observation before continuing.', 'not_dispatched', details);
  if (notice.reason === 'escape' || notice.reason === 'button') return new ComputerUseFailure('user_stopped', 'Desktop control was stopped for this turn. Do not retry; return to the user.', 'not_dispatched', details);
  if (notice.reason === 'window_closed') return new ComputerUseFailure('window_unavailable', 'The target window no longer exists. Discover or observe the intended related window.', 'not_dispatched', details);
  return new ComputerUseFailure('control_unavailable', 'Computer Use control worker closed or its lease expired. Observe again before continuing.', 'not_dispatched', details);
}
type Target = { hwnd: number; elements: Array<{ index: number; focused: boolean; bounds?: { x: number; y: number; width: number; height: number } }> };
type Pending = { resolve: (value: Notice) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Plugin-private presentation and take-over state, never a Runtime event projection. */
export class ComputerUsePresentation {
  #child?: ChildProcessWithoutNullStreams;
  #starting?: Promise<void>;
  #pending = new Map<number, Pending>();
  #sequence = 0;
  #owner = '';
  #stopped = new Set<string>();
  #paused = new Set<string>();
  #interruptions = new Map<string, ComputerUseFailure>();
  #watch?: { pulse: WaitPulse; hwnd: number };
  #controller?: AbortController;
  #idleTimer?: ReturnType<typeof setTimeout>;

  assertAvailable(scope: string): void {
    if (this.#stopped.has(scope)) throw this.#interruptions.get(scope) ?? computerUseNoticeFailure({ kind: 'stopped', reason: 'button' });
    if (this.#owner && this.#owner !== scope) throw new Error('Another Computer Use session owns the window. Wait for it to finish.');
  }

  async observe(scope: string, hwnd: number, language?: string): Promise<void> {
    this.assertAvailable(scope);
    const previous = this.#owner;
    this.#owner = scope;
    try {
      const labels = previous !== scope || language !== undefined ? computerUseControlLabels(language) : undefined;
      const result = await this.#send({ op: 'observe', scope, hwnd, labels });
      this.assertAvailable(scope);
      if (result.paused) {
        this.#paused.add(scope);
        this.#interruptions.set(scope, computerUseNoticeFailure({ ...result, kind: 'paused', reason: 'physical_input' }));
      } else this.#paused.delete(scope);
      if (!result.paused) this.#interruptions.delete(scope);
    } catch (error) { if (this.#owner === scope) this.#owner = previous; throw error; }
  }

  isPaused(scope: string): boolean { return this.#paused.has(scope) && !this.#stopped.has(scope); }
  async requestActivation(scope: string, target: { hwnd: number; processId?: number; title: string }, language?: string) {
    this.assertAvailable(scope);
    const t = uiText(resolveUiLanguage(language));
    const result = await this.#send({ op: 'activation_handoff', scope, hwnd: target.hwnd, process_id: target.processId,
      title: t('computerUse.activation.title'), body: t('computerUse.activation.body', { name: target.title }),
      activate: t('computerUse.activation.activate'), cancel: t('computerUse.activation.cancel') });
    return result.activation;
  }
  async activationStatus(scope: string) {
    if (this.#owner !== scope || !this.#child) return;
    return (await this.#send({ op: 'activation_status', scope })).activation;
  }
  async grantForeground(processId: number): Promise<Record<string, string>> {
    if (!Number.isSafeInteger(processId) || processId <= 0 || processId >= 0xffffffff) throw new Error('Invalid native worker process.');
    this.assertAvailable(this.#owner);
    const reply = await this.#send({ op: 'foreground_grant', scope: this.#owner, process_id: processId });
    return { CARDBUSH_FOREGROUND_GRANTED: reply.foreground_granted ? '1' : '0', CARDBUSH_FOREGROUND_GRANT_ERROR: String(reply.grant_error ?? 0) };
  }
  interruption(scope: string): ComputerUseFailure | undefined { return this.#interruptions.get(scope); }

  async action(scope: string, input: Record<string, unknown>, target: Target, signal?: AbortSignal) {
    this.assertAvailable(scope);
    if (this.#paused.has(scope)) throw this.#interruptions.get(scope) ?? computerUseNoticeFailure({ kind: 'paused' });
    const coordinate = input.action === 'drag' || input.action === 'scroll' || (input.action === 'click' && input.element_index == null);
    const semantic = input.action === 'invoke' || input.action === 'set_value' || (input.action === 'click' && !coordinate);
    const bounds = semantic ? target.elements.find((item) => item.index === input.element_index)?.bounds : undefined;
    const x = coordinate ? input.x : bounds ? Math.round(bounds.x + bounds.width / 2) : undefined;
    const y = coordinate ? input.y : bounds ? Math.round(bounds.y + bounds.height / 2) : undefined;
    const controller = new AbortController();
    this.#controller = controller;
    try {
      await this.#send({ op: 'action', scope, hwnd: target.hwnd, action: input.action, button: input.button, clicks: input.clicks, x, y,
        ...(input.action === 'drag' ? { to_x: input.to_x, to_y: input.to_y } : {}),
        element: bounds,
        coordinate_click: input.action === 'click' && input.element_index == null && typeof input.x === 'number' && typeof input.y === 'number' ? 1 : 0 });
      // Long paced input is active work. Native input activity maintains its
      // own watchdog; release/finish re-arms this process's idle cleanup.
      if (this.#idleTimer) { clearTimeout(this.#idleTimer); this.#idleTimer = undefined; }
      this.assertAvailable(scope);
      if (controller.signal.aborted) throw controller.signal.reason;
      return {
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        release: async () => {
          if (this.#controller === controller) this.#controller = undefined;
          if (this.#child) await this.#send({ op: 'idle', scope });
        },
      };
    } catch (error) {
      if (this.#controller === controller) this.#controller = undefined;
      throw error;
    }
  }

  async watch(scope: string, hwnd: number, processId: number, signal?: AbortSignal) {
    this.assertAvailable(scope);
    const interruption = this.interruption(scope);
    if (interruption && interruption.info.code !== 'window_changed') throw interruption;
    if (this.#owner !== scope || this.#controller || !this.#child)
      throw new ComputerUseFailure('observation_required', 'Observe the exact window before waiting.');
    const controller = this.#controller = new AbortController();
    const pulse = new WaitPulse();
    this.#watch = { pulse, hwnd };
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const release = async () => {
      if (this.#controller !== controller) return;
      this.#controller = undefined;
      this.#watch = undefined;
      if (this.#child && this.#owner === scope) await this.#send({ op: 'unwatch', scope });
    };
    try {
      await this.#send({ op: 'watch', scope, hwnd, process_id: processId });
      combined.throwIfAborted();
      return { signal: combined, pulse, release };
    } catch (error) {
      await release().catch(() => undefined);
      throw combined.reason ?? this.interruption(scope) ?? error;
    }
  }

  async suspend(): Promise<void> { if (this.#child) await this.#send({ op: 'suspend' }); }
  async restore(): Promise<void> { if (this.#child) await this.#send({ op: 'restore' }); }
  async pause(scope: string): Promise<void> {
    this.#paused.add(scope);
    if (this.#child) {
      const result = await this.#send({ op: 'pause', scope });
      if (result.paused && !this.#stopped.has(scope)) this.#interruptions.set(scope,
        computerUseNoticeFailure({ ...result, kind: 'paused', reason: this.#interruptions.get(scope)?.info.details?.source as string ?? 'physical_input' }));
    }
  }
  async hold(scope: string): Promise<void> {
    if (this.#owner !== scope || !this.#child) return;
    // Retain the same window surfaces while waiting for a fresh observation.
    // This neither synthesizes human activity nor resumes suspended input.
    await this.#send({ op: 'hold', scope });
  }
  async finish(scope: string): Promise<void> {
    if (this.#owner !== scope) return;
    this.#controller?.abort(new Error('Computer Use control session finished.'));
    // Completion must not clear an explicit user stop in the same turn.
    if (this.#child) await this.#send({ op: 'finish', scope });
    this.#owner = '';
    this.#paused.delete(scope);
    if (!this.#stopped.has(scope)) this.#interruptions.delete(scope);
    this.#controller = undefined;
    this.#watch = undefined;
  }

  dispose(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#child?.stdin.end();
  }

  async #start(): Promise<void> {
    if (this.#starting) return this.#starting;
    if (this.#child) return;
    this.#starting = this.#startWorker().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  async #startWorker(): Promise<void> {
    const executable = await prepareComputerUsePresentation();
    const child = spawn(executable, [], {
      // GUI subsystem: no console exists to hide. SW_HIDE startup flags would
      // also hide the first deliberate recovery window.
      windowsHide: false,
      stdio: 'pipe',
      env: process.env,
    });
    this.#child = child;
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-3000); });
    child.stdin.on('error', () => undefined);
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => { reject(new Error('Computer Use presentation did not start.')); child.kill(); }, 15_000);
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        try {
          const notice = JSON.parse(line) as Notice;
          if (notice.kind === 'ready') { clearTimeout(timeout); resolve(); return; }
          if (notice.kind === 'fatal') { stderr = String(notice.error ?? 'Native presentation protocol failed.').slice(-3000); child.kill(); return; }
          this.#notice(notice);
        } catch { /* Only the private, structured protocol is consumed. */ }
      });
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
      child.once('exit', () => {
        clearTimeout(timeout);
        const error = new Error(`Computer Use presentation closed${stderr ? `: ${stderr}` : '.'}`);
        reject(error);
        if (this.#child === child) {
          this.#child = undefined;
          if (this.#owner) this.#notice({ kind: 'stopped', scope: this.#owner, reason: 'presentation_closed' });
        }
        for (const item of this.#pending.values()) { clearTimeout(item.timer); item.reject(error); }
        this.#pending.clear();
        lines.close();
      });
    });
  }

  #notice(notice: Notice): void {
    if (notice.kind === 'ack' && typeof notice.id === 'number') {
      const pending = this.#pending.get(notice.id);
      if (!pending) return;
      clearTimeout(pending.timer); this.#pending.delete(notice.id);
      if (notice.error) pending.reject(computerUseFailure(notice.error)); else pending.resolve(notice);
      return;
    }
    if (!notice.scope || notice.scope !== this.#owner) return;
    if (this.#watch && notice.target_hwnd === this.#watch.hwnd &&
        (notice.kind === 'changed' || notice.kind === 'context_changed')) {
      this.#watch.pulse.notify();
      return;
    }
    if (notice.kind === 'paused' || notice.kind === 'stopped' || notice.kind === 'context_changed') {
      const error = computerUseNoticeFailure(notice);
      // A foreground transition (including an application's own popup) is not
      // physical user activity. Only explicit stop is latched for the turn.
      if (error.info.code === 'user_takeover') this.#paused.add(notice.scope);
      if (error.info.code === 'user_stopped') this.#stopped.add(notice.scope);
      if (this.#paused.has(notice.scope) && error.info.code === 'window_changed') return;
      this.#interruptions.set(notice.scope, error);
      if (notice.kind === 'stopped') this.#owner = '';
      this.#controller?.abort(error);
    }
  }

  async #send(command: Record<string, unknown>): Promise<Notice> {
    await this.#start();
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#child?.stdin.end();
      this.#idleTimer = undefined;
    }, 125_000);
    this.#idleTimer.unref();
    const id = ++this.#sequence;
    return new Promise<Notice>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#child?.kill();
        reject(new Error('Computer Use presentation acknowledgement timed out.'));
      }, 4000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child!.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    });
  }
}

export const computerUsePresentation = new ComputerUsePresentation();
