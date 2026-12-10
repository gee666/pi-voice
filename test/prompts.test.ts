import { test } from "node:test";
import assert from "node:assert/strict";

import { buildFormatInput, DICTATION_INSTRUCTIONS, FORMAT_SYSTEM_PROMPT } from "../extensions/prompts.ts";
import { lastAssistantText, messageText } from "../extensions/session-text.ts";

test("format input contains the raw transcript", () => {
  const input = buildFormatInput("um buy milk and eggs");
  assert.match(input, /buy milk and eggs/);
  assert.match(input, /Clean up this dictation/);
  assert.match(input, /<transcript>\n[\s\S]*\n<\/transcript>/);
});

test("system prompts are non-empty guidance", () => {
  assert.ok(FORMAT_SYSTEM_PROMPT.length > 50);
  assert.match(FORMAT_SYSTEM_PROMPT, /paragraph/i);
  assert.match(DICTATION_INSTRUCTIONS, /only transcribes/);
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