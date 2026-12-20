// Tiny concurrency limiter (no dependencies).

export function pLimit(concurrency) {
  const limit = Math.max(1, Math.floor(Number(concurrency) || 1));
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active++;
      (async () => {
        try {
          job.resolve(await job.fn());
        } catch (err) {
          job.reject(err);
        } finally {
          active--;
          pump();
        }
      })();
    }
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

export async function mapWithConcurrency(items, concurrency, fn) {
  const limit = pLimit(concurrency);
  return Promise.all(items.map((item, i) => limit(() => fn(item, i))));
}
