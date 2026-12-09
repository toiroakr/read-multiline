---
"@toiroakr/read-multiline": patch
---

Preserve UTF-8 characters and escape sequences across terminal input chunks, dispatch batched text and control keys in order, and keep fragmented bracketed-paste input intact.

Ignore framed terminal replies, match only registered key bindings, and flush buffered UTF-8 when the stream switches to string chunks.
