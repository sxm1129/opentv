import type { DesktopTracker } from './startup.ts';
import type { Metric } from './memory-sample.ts';

export function startMemorySampler(
  tracker: DesktopTracker, metrics: () => Metric[], sidecar: () => Promise<number | undefined>,
  load = () => import('./memory-sample.ts'),
) {
  if (Math.random() >= 0.05) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const active = () => !stopped && tracker.isActive();
  async function sample() {
    try {
      if (!active()) return;
      const { sampleMemory } = await load();
      if (active()) await sampleMemory(tracker, metrics, sidecar, active);
    } catch { /* fail-open: a missing chunk or disappearing process skips only this tick. */ }
    finally {
      // Space reports from completion so a slow import or RSS read cannot bunch them up.
      if (!stopped) schedule(60_000);
    }
  }
  function schedule(delay: number) {
    timer = setTimeout(sample, delay);
    timer.unref?.();
  }
  schedule(30_000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
