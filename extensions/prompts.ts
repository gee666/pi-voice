/**
 * Prompts for cleaning up dictation and for reading messages aloud.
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

/**
 * Session instructions for dictation. The session only transcribes: server VAD
 * never creates responses, so the model is never asked to reply.
 */
export const DICTATION_INSTRUCTIONS =
  "This session only transcribes the user's speech. Never respond.";

export const READ_ALOUD_INSTRUCTIONS = [
  "Read the following message aloud exactly as written, in a natural, friendly speaking voice.",
  "Do not add, remove, or change any words. Pronounce code and technical terms sensibly.",
].join(" ");

/** Build the user-message payload for a formatting request. */
export function buildFormatInput(transcript: string): string {
  return `Clean up this dictation. Keep every meaningful detail.\n\n<transcript>\n${transcript}\n</transcript>`;
}
