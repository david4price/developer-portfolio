/**
 * Self-introductions in model replies. The chat window already greets the visitor in the
 * assistant's name, and the voice rules say to introduce itself only when asked, but the small
 * model still adds "I'm Scar, David's dog." to greetings. So a reply loses such a short
 * introduction sentence (a greeting before it stays) unless the visitor asked about the
 * assistant. Only a bare introduction is removed: a sentence that goes on to say anything else
 * ("I'm Scar, and David has built…") is left whole, so no fact is ever dropped.
 */
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The configured name as a pattern: exact letters (a dog called Happy must not match "happy"),
 * any run of spaces, either apostrophe, and Unicode word edges (`\b` only knows ASCII).
 */
function namePattern(name: string): string {
  const body = escape(name.trim())
    .replace(/\s+/g, String.raw`\s+`)
    .replace(/['’]/g, "['’]");
  return String.raw`(?<![\p{L}\p{N}])${body}(?![\p{L}\p{N}])`;
}

/** Questions about the assistant itself, besides any that mention it by name. */
const ABOUT_ASSISTANT = [
  String.raw`\bwho(?:\s+are|\s+r|['’]re)\s+(?:you|u)\b`,
  String.raw`\bwhat\s+are\s+(?:you|u)\s*[?.!]*\s*$`,
  String.raw`\bwho(?:['’]s|\s+is)\s+this\b`,
  String.raw`\bwho\s+am\s+i\s+(?:talking|speaking|chatting)\b`,
  String.raw`\byour\s+name\b`,
  String.raw`\b(?:introduce|tell\s+me\s+about)\s+yourself\b`,
  String.raw`\b(?:are|r)\s+(?:you|u)\s+(?:an?\s+)?(?:ai|bot|robot|human|real|dog)\b`,
].join('|');

/** Whether the visitor asked about the assistant (or named it), so an introduction belongs. */
export function asksAboutAssistant(question: string, name: string): boolean {
  return new RegExp(`${ABOUT_ASSISTANT}|${namePattern(name)}`, 'iu').test(question);
}

/** "Hi", "Hello there", "Hey" with its punctuation, before the introduction. */
const GREETING = String.raw`([Hh]i|[Hh]ello|[Hh]ey)(?:\s+there)?\s*[!,.]?\s+`;
/** An optional short description ending in a dog word: ", David's dog", ", the developer's pup". */
const DESCRIPTION = String.raw`(?:,\s*[^\n.!?,:;\[\]\d]{1,40}?\s(?:dog|pup|puppy|sidekick|companion|guide))?`;

/**
 * The reply without bare "I'm <name>[, <owner>'s dog]." sentences, unless the question was about
 * the assistant. One that opens the reply may follow a greeting, which is kept and ends with
 * "!"; elsewhere the model tacks one on after its answer ("How can I help? I'm Scar, …"). A
 * reply that is nothing but the introduction is left alone, so there is always something to send.
 */
export function withoutIntroduction(reply: string, name: string, question: string): string {
  if (asksAboutAssistant(question, name)) return reply;
  const intro = String.raw`I(?:['’]|\s+a)m\s+${namePattern(name)}${DESCRIPTION}\s*[.!]+`;
  const opening = new RegExp(String.raw`^\s*(?:${GREETING})?${intro}\s*`, 'u');
  const later = new RegExp(String.raw`(?<=[.!?])\s+${intro}(?=\s|$)`, 'gu');
  const match = opening.exec(reply);
  const greeting = match?.[1];
  const rest = reply
    .slice(match?.[0].length ?? 0)
    .replace(later, '')
    .trim();
  if (rest === '' || rest === reply) return reply;
  if (match === null || greeting === undefined) return rest;
  return `${greeting.charAt(0).toUpperCase()}${greeting.slice(1)}! ${rest}`;
}
