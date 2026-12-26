export type InstallPhase = 'inspection' | 'acquisition' | 'staging' | 'python_prepare' | 'node_prepare'
  | 'python_install' | 'node_install' | 'publication' | 'verification';
type Outcome = 'completed' | 'failed' | 'cancelled' | 'unverified' | 'retained';

/** Per invocation, never stored in the manifest or sent as model text. */
export class PluginInstallTrace {
  private readonly started = performance.now();
  private since = this.started;
  private phase: InstallPhase = 'inspection';
  private readonly steps: { phase: InstallPhase; elapsed_ms: number; outcome: Outcome }[] = [];
  private published = false;

  enter = (next: InstallPhase) => {
    const now = performance.now();
    this.record(now, 'completed');
    this.phase = next;
    this.since = now;
  };

  committed = () => { this.published = true; };

  private record(now: number, outcome: Outcome) {
    this.steps.push({ phase: this.phase, elapsed_ms: Math.round(now - this.since), outcome });
  }

  finish(outcome: Outcome, cancellationSource?: 'caller' | 'process_deadline' | 'verification_deadline') {
    const now = performance.now();
    this.record(now, outcome);
    return { 'cardbush/installation': {
      outcome, elapsed_ms: Math.round(now - this.started), published: this.published, phases: this.steps,
      ...(cancellationSource && { cancellation_source: cancellationSource }),
    } };
  }
}
