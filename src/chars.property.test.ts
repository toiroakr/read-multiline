import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  charAtIndex,
  charBeforeIndex,
  colFromVisual,
  contentLength,
  stringWidth,
  visualCol,
} from "./chars.js";

const character = fc.oneof(
  fc.integer({ min: 0x20, max: 0x7e }).map(String.fromCodePoint),
  fc.integer({ min: 0x4e00, max: 0x9fff }).map(String.fromCodePoint),
  fc.integer({ min: 0x3041, max: 0x33bf }).map(String.fromCodePoint),
  fc.integer({ min: 0xac00, max: 0xd7af }).map(String.fromCodePoint),
  fc.integer({ min: 0xff01, max: 0xff60 }).map(String.fromCodePoint),
  fc.integer({ min: 0x10000, max: 0x10ffff }).map(String.fromCodePoint),
);
const characters = fc.array(character, { maxLength: 60 });

describe("character properties", () => {
  it("walks Unicode code points forwards and backwards at every boundary", () => {
    fc.assert(
      fc.property(characters, (chars) => {
        const text = chars.join("");
        let offset = 0;
        for (const char of chars) {
          expect(charAtIndex(text, offset)).toBe(char);
          offset += char.length;
          expect(charBeforeIndex(text, offset)).toBe(char);
        }
        expect(offset).toBe(text.length);
      }),
      { numRuns: 300 },
    );
  });

  it("round-trips code-unit boundaries through visual columns", () => {
    fc.assert(
      fc.property(characters, (chars) => {
        const text = chars.join("");
        let offset = 0;
        expect(colFromVisual(text, 0)).toBe(0);
        for (const char of chars) {
          offset += char.length;
          expect(colFromVisual(text, visualCol(text, offset))).toBe(offset);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("ignores SGR styling for mixed ASCII, CJK and supplementary characters", () => {
    fc.assert(
      fc.property(characters, fc.integer({ min: 30, max: 37 }), (chars, color) => {
        const styled = chars.map((char) => `\x1b[${color}m${char}\x1b[0m`).join("");
        expect(stringWidth(styled)).toBe(stringWidth(chars.join("")));
      }),
      { numRuns: 300 },
    );
  });

  it("counts content as Unicode code points including line separators", () => {
    fc.assert(
      fc.property(
        fc.array(
          characters.map((chars) => chars.join("")),
          { maxLength: 15 },
        ),
        (lines) => {
          expect(contentLength(lines)).toBe(Array.from(lines.join("\n")).length);
        },
      ),
      { numRuns: 300 },
    );
  });
});
