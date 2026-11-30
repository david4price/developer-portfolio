import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asksWhoAssistantIs, withoutIntroduction } from '../src/modules/chat/reply-introduction.js';

describe('withoutIntroduction', () => {
  it('drops an opening introduction and keeps the greeting before it', () => {
    const cases: [string, string][] = [
      [
        "Hi! I'm Scar, David's dog. How can I help you with the portfolio?",
        'Hi! How can I help you with the portfolio?',
      ],
      ["Hello, I'm Scar, the developer's dog. Ask me anything.", 'Hello! Ask me anything.'],
      ["hey there I am Scar, David's loyal dog! What's up?", "Hey! What's up?"],
      ["I'm Scar, David's dog. David has built a portfolio.", 'David has built a portfolio.'],
      ['I’m Scar. David builds APIs.', 'David builds APIs.'],
    ];
    for (const [reply, expected] of cases) {
      assert.equal(withoutIntroduction(reply, 'Scar', 'Hi'), expected, reply);
    }
  });

  it('keeps the introduction when the visitor asked who the assistant is', () => {
    const reply = "I'm Scar, David's dog. I'm an AI assistant speaking as Scar.";
    for (const question of [
      'Who are you?',
      'who r u',
      "What's your name?",
      'Are you an AI?',
      'Are you a real dog?',
      'Please introduce yourself',
    ]) {
      assert.ok(asksWhoAssistantIs(question), question);
      assert.equal(withoutIntroduction(reply, 'Scar', question), reply, question);
    }
  });

  it('leaves other replies alone', () => {
    for (const reply of [
      'David has built a portfolio. I’m Scar, by the way.',
      "Hi! I'm happy to help.",
      "I'm Scarlett's fan.",
      "I'm Scar.",
      'Woof!',
    ]) {
      assert.equal(withoutIntroduction(reply, 'Scar', 'Hello'), reply, reply);
    }
  });
});
