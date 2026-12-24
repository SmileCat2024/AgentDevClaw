import { availableParallelism } from 'node:os';

export const RESOURCE_REQUEST = 'system-diagnostics-resource-request';
export const RESOURCE_RESULT = 'system-diagnostics-resource-result';

export function createProcessResourceSampler({ clock = () => performance.now(), cpu = () => process.cpuUsage(), rss = () => process.memoryUsage.rss(), cores = availableParallelism() } = {}) {
  let previous;
  return () => {
    const at = clock();
    const usage = cpu();
    const total = usage.user + usage.system;
    const elapsed = previous ? at - previous.at : 0;
    const used = previous ? total - previous.total : -1;
    previous = { at, total };
    return {
      rssBytes: rss(),
      cpuPercent: elapsed > 0 && used >= 0 ? Math.round(used / elapsed / Math.max(1, cores)) / 10 : null,
    };
  };
}
