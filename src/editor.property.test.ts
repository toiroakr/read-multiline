import * as fc from "fast-check";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { _resetKittyDetection, buildHelpFooter } from "./footer.js";
import { readMultiline, type TTYInput } from "./index.js";
import { buildPromptHeader, computeHeaderHeight, resolveStateful } from "./style.js";
import { viewportColumn, viewportIndex } from "./viewport.js";

const character = fc.constantFrom("a", " ", "z", "中", "あ", "😀", "é");
const text = fc.array(character, { maxLength: 20 }).map((chars) => chars.join(""));

afterEach(() => _resetKittyDetection());

function terminal() {
  _resetKittyDetection(false);
  const input = new EventEmitter() as TTYInput & EventEmitter;
  input.isTTY = true;
  input.setRawMode = vi.fn();
  input.resume = vi.fn();
  input.pause = vi.fn();
  const output = { write: () => true } as NodeJS.WritableStream;
  return { input, output, send: (value: string) => input.emit("data", Buffer.from(value)) };
}

describe("editor interaction properties", () => {
  it("matches a code-point buffer model across arbitrary edits and cursor moves", async () => {
    const operation = fc.oneof(
      character.map((char) => ({ kind: "insert" as const, char })),
      fc
        .constantFrom("left", "right", "backspace", "delete", "newline", "home", "end")
        .map((kind) => ({ kind, char: "" })),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(operation, { maxLength: 80 }), async (operations) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        const buffer: string[] = [];
        let cursor = 0;
        for (const { kind, char } of operations) {
          if (kind === "insert" || kind === "newline") {
            buffer.splice(cursor++, 0, kind === "newline" ? "\n" : char);
            tty.send(kind === "newline" ? "\x1b[13;2u" : char);
          } else if (kind === "left") {
            cursor = Math.max(0, cursor - 1);
            tty.send("\x1b[D");
          } else if (kind === "right") {
            cursor = Math.min(buffer.length, cursor + 1);
            tty.send("\x1b[C");
          } else if (kind === "backspace") {
            if (cursor > 0) buffer.splice(--cursor, 1);
            tty.send("\x7f");
          } else if (kind === "delete") {
            buffer.splice(cursor, 1);
            tty.send("\x1b[3~");
          } else if (kind === "home") {
            while (cursor > 0 && buffer[cursor - 1] !== "\n") cursor--;
            tty.send("\x1b[H");
          } else {
            while (cursor < buffer.length && buffer[cursor] !== "\n") cursor++;
            tty.send("\x1b[F");
          }
        }
        tty.send("\r");
        expect(await pending).toEqual([buffer.join(""), null]);
        expect(tty.input.listenerCount("data")).toBe(0);
      }),
      { numRuns: 200 },
    );
  });

  it("restores an entire grouped insertion through undo and redo", async () => {
    await fc.assert(
      fc.asyncProperty(text, text, fc.boolean(), async (initialValue, inserted, redo) => {
        fc.pre(inserted.length > 0);
        const tty = terminal();
        const pending = readMultiline("", { ...tty, initialValue });
        for (const char of inserted) tty.send(char);
        tty.send("\x1a");
        if (redo) tty.send("\x19");
        tty.send("\r");
        expect(await pending).toEqual([initialValue + (redo ? inserted : ""), null]);
      }),
      { numRuns: 150 },
    );
  });

  it("never accepts more Unicode characters than maxLength", async () => {
    await fc.assert(
      fc.asyncProperty(text, fc.integer({ min: 1, max: 15 }), async (value, maxLength) => {
        const tty = terminal();
        const pending = readMultiline("", { ...tty, maxLength });
        for (const char of value) tty.send(char);
        tty.send("\r");
        expect(await pending).toEqual([Array.from(value).slice(0, maxLength).join(""), null]);
      }),
      { numRuns: 150 },
    );
  });

  it("round-trips grapheme boundaries through viewport columns", () => {
    const grapheme = fc.constantFrom("a", "中", "e\u0301", "👩‍💻", "🇯🇵");
    fc.assert(
      fc.property(fc.array(grapheme, { maxLength: 30 }), (chars) => {
        const value = chars.join("");
        let index = 0;
        for (const char of chars) {
          index += char.length;
          expect(viewportIndex(value, viewportColumn(value, index))).toBe(index);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("keeps footer action order in inline layouts and obeys grid line limits", () => {
    _resetKittyDetection(true);
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom("undo", "redo", "cancel", "eof", "history"), {
          minLength: 1,
        }),
        fc.integer({ min: 1, max: 5 }),
        (items, maxLines) => {
          const inline = buildHelpFooter({ items, separator: " | " });
          const labels = items.map((item) => (item === "eof" ? "EOF" : item));
          expect(inline.split(" | ").map((part) => part.slice(part.lastIndexOf(" ") + 1))).toEqual(
            labels,
          );
          expect(buildHelpFooter({ items, columns: 1, maxLines }).split("\n").length).toBe(
            Math.min(items.length, maxLines),
          );
        },
      ),
      { numRuns: 300 },
    );
    _resetKittyDetection();
  });

  it("resolves state-specific prompt text and counts header lines", () => {
    fc.assert(
      fc.property(text, text, text, (pending, submitted, prompt) => {
        const prefix = { pending, submitted };
        expect(resolveStateful(prefix, "error")).toBe(pending);
        expect(resolveStateful(prefix, "cancelled")).toBe(pending);
        expect(buildPromptHeader(prefix, prompt, undefined, "submitted")).toBe(submitted + prompt);
        expect(computeHeaderHeight(`${pending}\n${submitted}`)).toBe(2);
      }),
      { numRuns: 300 },
    );
  });
});

it("preserves UTF-8 text under generated byte-level chunk boundaries", async () => {
  await fc.assert(
    fc.asyncProperty(
      text,
      fc.array(fc.integer({ min: 1, max: 5 }), { minLength: 1, maxLength: 20 }),
      async (value, sizes) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        const bytes = Buffer.from(value);
        let offset = 0;
        let index = 0;
        while (offset < bytes.length) {
          const end = Math.min(bytes.length, offset + sizes[index++ % sizes.length]!);
          tty.input.emit("data", bytes.subarray(offset, end));
          offset = end;
        }
        tty.send("\r");
        expect(await pending).toEqual([value, null]);
      },
    ),
    { numRuns: 200, examples: [["😀", [1]]] },
  );
});

it("dispatches control keys after truncated UTF-8 input", async () => {
  const character = fc.constantFrom("é", "中", "😀");
  await fc.assert(
    fc.asyncProperty(
      character,
      fc.nat(),
      fc.boolean(),
      fc.boolean(),
      async (value, offset, cancel, batched) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        let result: Awaited<typeof pending> | undefined;
        void pending.then((value) => {
          result = value;
        });
        const bytes = Buffer.from(value);
        const truncated = bytes.subarray(0, 1 + (offset % (bytes.length - 1)));
        const key = Buffer.from(cancel ? "\x03" : "\r");
        if (batched) tty.input.emit("data", Buffer.concat([truncated, key]));
        else {
          tty.input.emit("data", truncated);
          tty.input.emit("data", key);
        }
        await Promise.resolve();
        const completed = result !== undefined;
        if (!completed) tty.send("\x03");
        await pending;
        expect(completed).toBe(true);
        if (cancel) expect(result![1]).toEqual({ kind: "cancel", message: "Input cancelled" });
        else expect(result).toEqual(["\ufffd", null]);
      },
    ),
    {
      numRuns: 100,
      examples: [
        ["😀", 1, true, false],
        ["😀", 1, true, true],
        ["😀", 1, false, false],
        ["😀", 1, false, true],
      ],
    },
  );
});

it("preserves fragmented escape keys after truncated UTF-8 input", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("é", "中", "😀"),
      fc.nat(),
      fc.constantFrom("D", "H"),
      async (value, offset, direction) => {
        const tty = terminal();
        const pending = readMultiline("", { ...tty, initialValue: "ab" });
        const bytes = Buffer.from(value);
        tty.input.emit("data", bytes.subarray(0, 1 + (offset % (bytes.length - 1))));
        tty.send("\x1b");
        tty.send(`[${direction}`);
        tty.send("X");
        tty.send("\r");
        expect(await pending).toEqual([direction === "D" ? "abX\ufffd" : "Xab\ufffd", null]);
      },
    ),
    {
      examples: [
        ["😀", 1, "D"],
        ["😀", 1, "H"],
      ],
      numRuns: 100,
    },
  );
});

it("dispatches batched text and keys across arbitrary input chunks", async () => {
  await fc.assert(
    fc.asyncProperty(
      text,
      fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 1, maxLength: 20 }),
      async (prefix, sizes) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        let completed = false;
        void pending.then(() => {
          completed = true;
        });
        const bytes = Buffer.concat([
          Buffer.from(prefix),
          Buffer.from([0xf0, 0x9f]),
          Buffer.from("\x1b[DX\rignored"),
        ]);
        let offset = 0;
        let index = 0;
        while (offset < bytes.length) {
          const end = Math.min(bytes.length, offset + sizes[index++ % sizes.length]!);
          tty.input.emit("data", bytes.subarray(offset, end));
          offset = end;
        }
        await Promise.resolve();
        const submitted = completed;
        if (!completed) tty.send("\x03");
        expect(await pending).toEqual([prefix + "X\ufffd", null]);
        expect(submitted).toBe(true);
      },
    ),
    {
      numRuns: 100,
      examples: [
        ["a", [100]],
        ["a", [5, 1, 1]],
        ["", [1]],
      ],
    },
  );
});

it("preserves pasted text and fragmented paste markers across arbitrary chunks", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 10 }), { minLength: 1, maxLength: 20 }),
      async (sizes) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        const bytes = Buffer.from("\x1b[200~hello\r\n中\x03\x1b[D\x1b[201~\rignored");
        let offset = 0;
        let index = 0;
        while (offset < bytes.length) {
          const end = Math.min(bytes.length, offset + sizes[index++ % sizes.length]!);
          tty.input.emit("data", bytes.subarray(offset, end));
          offset = end;
        }
        tty.send("\r");
        expect(await pending).toEqual(["hello\n中[D", null]);
      },
    ),
    { numRuns: 100, examples: [[[1]], [[100]]] },
  );
});

it("does not insert surrogate fragments from unknown Alt keys", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("😀", "𠮷", "中"), async (value) => {
      const tty = terminal();
      const pending = readMultiline("", tty);
      tty.send("\x1b" + value);
      tty.send("X\r");
      expect(await pending).toEqual(["X", null]);
    }),
    { numRuns: 20, examples: [["😀"]] },
  );
});

it("ignores fragmented Linux-console function keys", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("A", "B", "C", "D", "E"),
      fc.integer({ min: 1, max: 4 }),
      async (key, size) => {
        const tty = terminal();
        const pending = readMultiline("", { ...tty, initialValue: "ab" });
        const sequence = "\x1b[[" + key;
        for (let i = 0; i < sequence.length; i += size) tty.send(sequence.slice(i, i + size));
        tty.send("X\r");
        tty.send("\r");
        expect(await pending).toEqual(["abX", null]);
      },
    ),
    {
      numRuns: 30,
      examples: [
        ["A", 4],
        ["A", 1],
      ],
    },
  );
});

it("dispatches control keys after incomplete SS3 sequences", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), fc.boolean(), async (cancel, batched) => {
      const tty = terminal();
      const pending = readMultiline("", { ...tty, initialValue: "ab" });
      let completed = false;
      void pending.then(() => {
        completed = true;
      });
      const key = cancel ? "\x03" : "\r";
      if (batched) tty.send("\x1bO" + key);
      else {
        tty.send("\x1bO");
        tty.send(key);
      }
      await Promise.resolve();
      const dispatched = completed;
      if (!completed) tty.send("\x03");
      expect(await pending).toEqual([
        "ab",
        cancel ? { kind: "cancel", message: "Input cancelled" } : null,
      ]);
      expect(dispatched).toBe(true);
    }),
    {
      numRuns: 20,
      examples: [
        [true, true],
        [false, false],
      ],
    },
  );
});

it("keeps an ESC prefix alive while a UTF-8 character is arriving", async () => {
  vi.useFakeTimers();
  try {
    const tty = terminal();
    const pending = readMultiline("", tty);
    tty.send("\x1b");
    await vi.advanceTimersByTimeAsync(30);
    tty.input.emit("data", Buffer.from([0xc3]));
    await vi.advanceTimersByTimeAsync(30);
    tty.input.emit("data", Buffer.from([0xa9]));
    tty.send("X\r");
    expect(await pending).toEqual(["X", null]);
  } finally {
    vi.useRealTimers();
  }
});

it("ignores framed terminal replies across input chunks", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("]\x07", "]\x1b\\", "P\x1b\\", "X\x1b\\", "^\x1b\\", "_\x1b\\"),
      fc.integer({ min: 1, max: 40 }),
      async (ending, size) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        const sequence = "\x1b" + ending[0] + "10;rgb:ffff/ffff/ffff" + ending.slice(1) + "X\r";
        for (let i = 0; i < sequence.length; i += size) tty.send(sequence.slice(i, i + size));
        tty.send("\r");
        expect(await pending).toEqual(["X", null]);
      },
    ),
    {
      numRuns: 40,
      examples: [
        ["]\x07", 40],
        ["]\x1b\\", 1],
      ],
    },
  );
});

it("retains a partial paste-start marker beyond the ESC timeout", async () => {
  vi.useFakeTimers();
  try {
    const tty = terminal();
    const pending = readMultiline("", tty);
    tty.send("\x1b[20");
    await vi.advanceTimersByTimeAsync(80);
    tty.send("0~a\rb\x1b[201~\r");
    expect(await pending).toEqual(["a\nb", null]);
  } finally {
    vi.useRealTimers();
  }
});

it("inserts text that matches inherited property names", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("constructor", "toString", "valueOf", "__proto__"),
      async (value) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        try {
          tty.send(value + "\r");
          tty.send("\r");
          expect(await pending).toEqual([value, null]);
        } finally {
          tty.send("\x03");
        }
      },
    ),
    { numRuns: 20, examples: [["constructor"]] },
  );
});

it("flushes truncated UTF-8 before switching to string chunks", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom("é", "中", "😀"), fc.nat(), async (value, offset) => {
      const tty = terminal();
      const pending = readMultiline("", tty);
      const bytes = Buffer.from(value);
      tty.input.emit("data", bytes.subarray(0, 1 + (offset % (bytes.length - 1))));
      tty.input.emit("data", "X");
      tty.input.emit("data", "\r");
      expect(await pending).toEqual(["\ufffdX", null]);
    }),
    { numRuns: 30 },
  );
});

it("preserves cancellation after a delayed incomplete terminal sequence", async () => {
  vi.useFakeTimers();
  try {
    for (const prefix of ["\x1b[20", "\x1b]10;rgb:", "\x1bPdata", "\x1bO"]) {
      const tty = terminal();
      const pending = readMultiline("", tty);
      tty.send(prefix);
      await vi.advanceTimersByTimeAsync(80);
      tty.send("\x03");
      expect(await pending).toEqual(["", { kind: "cancel", message: "Input cancelled" }]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("preserves fragmented UTF-8 in pipe input", async () => {
  await fc.assert(
    fc.asyncProperty(
      text,
      fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 1, maxLength: 10 }),
      async (value, sizes) => {
        const input = new EventEmitter() as EventEmitter & NodeJS.ReadableStream;
        const pending = readMultiline("", { input });
        const bytes = Buffer.from(value + "\n");
        let offset = 0;
        let index = 0;
        while (offset < bytes.length) {
          const end = Math.min(bytes.length, offset + sizes[index++ % sizes.length]!);
          input.emit("data", bytes.subarray(offset, end));
          offset = end;
        }
        input.emit("end");
        expect(await pending).toEqual([value, null]);
      },
    ),
    { numRuns: 100, examples: [["😀", [1]]] },
  );
});

it("flushes truncated pipe input at EOF or before a string chunk", async () => {
  await fc.assert(
    fc.asyncProperty(fc.boolean(), async (stringChunk) => {
      const input = new EventEmitter() as EventEmitter & NodeJS.ReadableStream;
      const pending = readMultiline("", { input });
      input.emit("data", Buffer.from([0xf0, 0x9f]));
      if (stringChunk) input.emit("data", "X");
      input.emit("end");
      expect(await pending).toEqual([stringChunk ? "\ufffdX" : "\ufffd", null]);
    }),
    { numRuns: 10 },
  );
});

it("recovers from an unterminated terminal reply after inactivity", async () => {
  vi.useFakeTimers();
  try {
    const tty = terminal();
    const pending = readMultiline("", tty);
    tty.send("\x1b]10;unfinished");
    await vi.advanceTimersByTimeAsync(1001);
    tty.send("X\r");
    expect(await pending).toEqual(["X", null]);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds incomplete terminal sequence buffering", async () => {
  const tty = terminal();
  const pending = readMultiline("", tty);
  tty.send("\x1b[" + "1".repeat(5000));
  tty.send("X\r");
  tty.send("\r");
  expect(await pending).toEqual(["X", null]);
});

it("discards large framed replies without retaining their payload", async () => {
  const tty = terminal();
  const pending = readMultiline("", tty);
  tty.send("\x1b]52;c;" + "a".repeat(5000));
  tty.send("a".repeat(5000));
  tty.send("\x07X\r");
  expect(await pending).toEqual(["X", null]);
});

it("keeps payload control bytes inside framed terminal replies", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("]", "P", "X", "^", "_"),
      fc.integer({ min: 1, max: 64 }),
      async (prefix, size) => {
        const tty = terminal();
        const pending = readMultiline("", tty);
        const sequence = "\x1b" + prefix + "qfirst\rsecond\x1b[13u\n\t\0\x7fend\x1b\\X\r";
        for (let i = 0; i < sequence.length; i += size) tty.send(sequence.slice(i, i + size));
        tty.send("\x03");
        expect(await pending).toEqual(["X", null]);
      },
    ),
    {
      numRuns: 30,
      examples: [
        ["P", 64],
        ["X", 1],
      ],
    },
  );
});
