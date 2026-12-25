import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { appendHistory } from "./history.js";

describe("history properties", () => {
  it("keeps the newest entries in order after any sequence of appends without mutating inputs", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string(), { maxLength: 40 }),
        fc.array(fc.string(), { maxLength: 40 }),
        fc.integer({ min: 1, max: 30 }),
        (initial, additions, limit) => {
          let actual = initial;
          const all = [...initial];
          for (const entry of additions) {
            const previous = actual;
            const snapshot = [...previous];
            actual = appendHistory(previous, entry, limit);
            all.push(entry);
            expect(actual).toEqual(all.slice(-limit));
            expect(actual).not.toBe(previous);
            expect(previous).toEqual(snapshot);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("preserves every entry when the limit is absent or nonpositive", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string()),
        fc.string(),
        fc.option(fc.integer({ min: -100, max: 0 }), { nil: undefined }),
        (entries, entry, limit) => {
          expect(appendHistory(entries, entry, limit)).toEqual([...entries, entry]);
        },
      ),
      { numRuns: 300 },
    );
  });
});
