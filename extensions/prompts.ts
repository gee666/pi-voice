/**
 * Prompts for cleaning up dictation and summarizing voice conversations,
 * plus transcript rendering helpers.
 */

export const FORMAT_SYSTEM_PROMPT = [
  "You clean up raw speech-to-text transcripts from voice dictation.",
  "Rules:",
  "- Fix punctuation, capitalization, and grammar without changing meaning.",
  "- Split the text into clear paragraphs where the topic shifts.",
  "- Remove filler words, hesitations, false starts, and repeated phrases.",
  "- Turn enumerations into proper Markdown lists when the speaker lists items.",
  "- Keep technical terms, names, and code identifiers exactly as spoken when recognizable.",
  "- Never add information that was not spoken.",
  "Output only the cleaned text: no quotes, no preamble, no explanation.",
].join("\n");

export const SUMMARIZE_SYSTEM_PROMPT = [
  "You summarize voice conversations into clean, well-formatted notes.",
  "Rules:",
  "- Capture decisions, action items, open questions, and key points.",
  "- Use short paragraphs and Markdown lists; keep it concise but complete.",
  "- Preserve the user's intent and important specifics (names, numbers, choices).",
  "- Write in the same language as the conversation.",
  "Output only the summary: no quotes, no preamble, no explanation.",
].join("\n");

export const DICTATION_INSTRUCTIONS = [
  "You are a voice dictation assistant. The user is speaking to you; your only job is to listen.",
  "Do not respond with speech or text content beyond brief acknowledgements if needed.",
].join(" ");

export const READ_ALOUD_INSTRUCTIONS = [
  "Read the following message aloud exactly as written, in a natural, friendly speaking voice.",
  "Do not add, remove, or change any words. Pronounce code and technical terms sensibly.",
].join(" ");

export const TALK_INSTRUCTIONS = [
  "You are having a natural spoken conversation with the user.",
  "Keep replies short and conversational (one to three sentences) unless asked for more.",
  "Ask clarifying questions when the user's intent is unclear.",
].join(" ");

export interface TranscriptTurn {
  role: "user" | "assistant";
  text: string;
}

/** Render turns as labeled lines for the formatting/summarization model. */
export function buildTranscriptText(turns: TranscriptTurn[]): string {
  return turns
    .filter((turn) => turn.text.trim().length > 0)
    .map((turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text.trim()}`)
    .join("\n");
}

/** Build the user-message payload for a formatting request. */
export function buildFormatInput(transcript: string): string {
  return `Clean up this dictation:\n\n${transcript}`;
}

/** Build the user-message payload for a summarization request. */
export function buildSummarizeInput(turns: TranscriptTurn[]): string {
  return `Summarize this voice conversation:\n\n${buildTranscriptText(turns)}`;
}