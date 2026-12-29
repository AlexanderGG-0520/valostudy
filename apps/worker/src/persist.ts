const REPORT_INTERVAL_MS = 2_000;

/** Upload with bounded concurrency and report the actual count, not just percentage changes. */
export async function persistFrames<T>(
  items: readonly T[],
  concurrency: number,
  upload: (item: T) => Promise<void>,
  report: (completed: number) => Promise<void>,
  now: () => number = Date.now,
) {
  let nextIndex = 0;
  let completed = 0;
  let reported = 0;
  let nextReportAt = -Infinity;
  let reporting = false;
  let failed = false;
  let firstError: unknown;

  await Promise.all(Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (!failed) {
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await upload(items[index]);
          completed += 1;
          // Only one DB write can be in flight; counts therefore cannot regress.
          if (!failed && !reporting && now() >= nextReportAt) {
            reporting = true;
            const count = completed;
            try {
              await report(count);
              reported = count;
              nextReportAt = now() + REPORT_INTERVAL_MS;
            } finally {
              reporting = false;
            }
          }
        } catch (error) {
          if (!failed) firstError = error;
          failed = true;
          return;
        }
      }
    },
  ));

  if (failed) throw firstError;
  // Flush the exact final count even when the last upload was inside the throttle window.
  if (reported !== completed) await report(completed);
}
