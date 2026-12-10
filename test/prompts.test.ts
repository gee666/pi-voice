import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildFormatInput,
  buildSummarizeInput,
  buildTranscriptText,
  FORMAT_SYSTEM_PROMPT,
  SUMMARIZE_SYSTEM_PROMPT,
} from "../extensions/prompts.ts";
import { lastAssistantText, messageText } from "../extensions/session-text.ts";

test("format input contains the raw transcript", () => {
  const input = buildFormatInput("um buy milk and eggs");
  assert.match(input, /buy milk and eggs/);
  assert.match(input, /Clean up this dictation/);
});

test("transcript text renders labeled turns and skips empties", () => {
  const text = buildTranscriptText([
    { role: "user", text: "hello" },
    { role: "assistant", text: "hi there" },
    { role: "user", text: "   " },
  ]);
  assert.equal(text, "User: hello\nAssistant: hi there");
});

test("summarize input embeds the rendered transcript", () => {
  const input = buildSummarizeInput([
    { role: "user", text: "let's ship friday" },
    { role: "assistant", text: "sounds good" },
  ]);
  assert.match(input, /Summarize this voice conversation/);
  assert.match(input, /User: let's ship friday/);
  assert.match(input, /Assistant: sounds good/);
});

test("system prompts are non-empty guidance", () => {
  assert.ok(FORMAT_SYSTEM_PROMPT.length > 50);
  assert.ok(SUMMARIZE_SYSTEM_PROMPT.length > 50);
  assert.match(FORMAT_SYSTEM_PROMPT, /paragraph/i);
  assert.match(SUMMARIZE_SYSTEM_PROMPT, /summar/i);
});

test("messageText extracts text blocks only", () => {
  const text = messageText([
    { type: "thinking", thinking: "hmm" },
    { type: "text", text: "first" },
    { type: "text", text: "second" },
    { type: "toolCall", name: "x" },
  ]);
  assert.equal(text, "first\nsecond");
  assert.equal(messageText("not an array"), "");
  assert.equal(messageText([{ type: "text" }]), "");
});

test("lastAssistantText walks backwards and skips empty assistants", () => {
  const entries = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "  " }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "again" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } },
    { type: "custom", customType: "noise" },
  ];
  assert.equal(lastAssistantText(entries), "the answer");
});

test("lastAssistantText returns undefined when there is no assistant message", () => {
  assert.equal(lastAssistantText([]), undefined);
  assert.equal(lastAssistantText([{ type: "message", message: { role: "user", content: [] } }]), undefined);
});