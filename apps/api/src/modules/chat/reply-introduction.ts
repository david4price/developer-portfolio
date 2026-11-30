/**
 * Self-introductions in model replies. The chat window already greets the visitor in the
 * assistant's name, and the voice rules say to introduce itself only when asked, but the small
 * model still opens greetings with "I'm Scar, …'s dog." So a reply that opens that way loses the
 * introduction sentence (a greeting before it stays) unless the visitor asked who it is.
 */
const ASKS_WHO = new RegExp(
  [
    String.raw`\b(?:who|what)\s+(?:are|r)\s+(?:you|u)\b`,
    String.raw`\byour\s+name\b`,
    String.raw`\bintroduce\s+yourself\b`,
    String.raw`\b(?:are|r)\s+(?:you|u)\s+(?:an?\s+)?(?:ai|bot|robot|human|real|dog)\b`,
  ].join('|'),
  'iu',
);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether the visitor asked who or what the assistant is, so an introduction belongs. */
export function asksWhoAssistantIs(question: string): boolean {
  return ASKS_WHO.test(question);
}

/**
 * The reply without an opening "I'm <name>…" sentence, unless the question asked for one. A
 * greeting before it ("Hi!", "Hello,") is kept and ends with "!". A reply that is nothing but the
 * introduction is left alone, so there is always something to send.
 */
export function withoutIntroduction(reply: string, name: string, question: string): string {
  if (asksWhoAssistantIs(question)) return reply;
  const opening = new RegExp(
    String.raw`^(?:(hi|hello|hey)(?:\s+there)?\s*[!,.]?\s+)?I(?:'|’|\s+a)m\s+${escape(name)}\b[^.!?\n]*[.!]+\s*`,
    'iu',
  );
  const match = opening.exec(reply);
  if (match === null) return reply;
  const rest = reply.slice(match[0].length).trim();
  if (rest === '') return reply;
  const greeting = match[1];
  return greeting === undefined
    ? rest
    : `${greeting[0]?.toUpperCase()}${greeting.slice(1)}! ${rest}`;
}
