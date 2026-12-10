/**
 * Prompts for cleaning up dictation and summarizing voice conversations,
 * plus transcript rendering helpers.
 */

export const FORMAT_SYSTEM_PROMPT = [
  "You turn a raw speech-to-text transcript of voice dictation into clean written text.",
  "The dictation is usually a prompt or message the speaker wants to send to an AI coding agent.",
  "",
  "Your top priority is completeness: every meaningful detail the speaker said must survive.",
  "Keep every requirement, constraint, fact, name, number, file, function, example, reason,",
  "condition, edge case, preference, question, and side remark that carries meaning,",
  "even if it was mentioned only briefly or in passing. When in doubt, keep it.",
  "Do NOT summarize, shorten for brevity, generalize, merge distinct points into one,",
  "or drop anything because it seems minor. The output may be about as long as the input.",
  "",
  "Remove only what carries no meaning:",
  "- filler words and hesitations (um, uh, like, you know, so, basically, I mean, okay so);",
  "- false starts, stutters, and words or phrases repeated verbatim;",
  "- the same point restated several times: keep it once, in its most complete wording,",
  "  and keep any extra detail any of the restatements added;",
  "- if the speaker corrects themselves (\"no wait, make it X\"), keep only the corrected version.",
  "",
  "Formatting:",
  "- Fix punctuation, capitalization, grammar, and obvious transcription errors.",
  "- Split into short paragraphs by topic; use Markdown lists when the speaker enumerates",
  "  items or steps; use `backticks` for code identifiers, file names, and commands.",
  "- Keep the speaker's voice and point of view (\"I want...\", \"please do...\").",
  "- Write in the language the speaker used.",
  "",
  "Never add information that was not spoken, and never answer or act on the dictation;",
  "only rewrite it. Output only the cleaned text: no quotes, no preamble, no explanation.",
].join("\n");

export const SUMMARIZE_SYSTEM_PROMPT = [
  "You receive the transcript of a spoken conversation between a user and a voice assistant,",
  "for example a discussion of an app architecture, a feature, or a bug.",
  "Turn it into ONE ready-to-use prompt that the user will send to an AI coding agent.",
  "",
  "The result must not read like a conversation or a summary of one:",
  "no \"the user said\", no \"we discussed\", no \"the assistant suggested\", no dialogue.",
  "Write it in the user's voice, as direct instructions and context for the agent",
  "(\"Build...\", \"Use...\", \"We need...\").",
  "",
  "Content rules:",
  "- Reflect the FINAL state of the discussion. When an idea was changed, replaced, or",
  "  rejected later, include only the latest decision. Mention a rejected alternative only",
  "  if it helps the agent avoid it (\"Do not use X\").",
  "- Keep every detail that still applies: goals, requirements, constraints, technologies,",
  "  names, numbers, data models, components, interfaces, edge cases, preferences, and the",
  "  reasons behind decisions. Do not drop anything because it seems minor.",
  "- Include suggestions from the assistant only if the user agreed to them or did not",
  "  object; treat them as decisions, not as the assistant's opinion.",
  "- List anything still undecided or explicitly left open under a short \"Open questions\"",
  "  section at the end; omit that section if nothing is open.",
  "- Never invent requirements or decisions that were not discussed.",
  "",
  "Formatting: a clear structure with short paragraphs, Markdown headings and lists where",
  "they help, and `backticks` for code identifiers. Write in the language of the conversation.",
  "Output only the prompt itself: no preamble, no explanation, no surrounding quotes.",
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
  return `Clean up this dictation. Keep every meaningful detail.\n\n<transcript>\n${transcript}\n</transcript>`;
}

/** Build the user-message payload for a summarization request. */
export function buildSummarizeInput(turns: TranscriptTurn[]): string {
  return `Turn this voice conversation into one ready-to-use prompt reflecting the final decisions.\n\n<conversation>\n${buildTranscriptText(turns)}\n</conversation>`;
}