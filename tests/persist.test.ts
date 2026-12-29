import { expect, it, vi } from "vitest";
import { persistFrames } from "../apps/worker/src/persist";

it("updates counts by elapsed time even within a single percentage point", async () => {
  let time = 0;
  const report = vi.fn(async (_count: number) => {});
  await persistFrames(Array.from({ length: 10_000 }, (_, i) => i), 1, async () => {
    time += 100;
  }, report, () => time);
  expect(report.mock.calls.slice(0, 3)).toEqual([[1], [21], [41]]);
  expect(report.mock.calls.at(-1)).toEqual([10_000]);
});

it("serializes progress writes and flushes the final count with concurrent uploads", async () => {
  let release!: () => void;
  const firstWrite = new Promise<void>((resolve) => { release = resolve; });
  const counts: number[] = [];
  const task = persistFrames([1, 2, 3, 4], 4, async () => {}, async (count) => {
    if (count === 1) await firstWrite;
    counts.push(count);
  }, () => 0);
  await Promise.resolve();
  await Promise.resolve();
  expect(counts).toEqual([]);
  release();
  await task;
  expect(counts).toEqual([1, 4]);
});

it("bounds concurrent requests", async () => {
  let active = 0;
  let peak = 0;
  await persistFrames([1, 2, 3, 4, 5], 2, async () => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
  }, async () => {}, () => 0);
  expect(peak).toBe(2);
});

it("propagates failed uploads without reporting full completion", async () => {
  const report = vi.fn(async (_count: number) => {});
  await expect(persistFrames([1, 2, 3], 1, async (item) => {
    if (item === 2) throw new Error("R2 unavailable");
  }, report, () => 0)).rejects.toThrow("R2 unavailable");
  expect(report.mock.calls).toEqual([[1]]);
});
