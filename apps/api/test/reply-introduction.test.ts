import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { asksAboutAssistant, withoutIntroduction } from '../src/modules/chat/reply-introduction.js';

describe('withoutIntroduction', () => {
  it('drops a bare opening introduction and keeps the greeting before it', () => {
    const cases: [string, string][] = [
      [
        "Hi! I'm Scar, David's dog. How can I help you with the portfolio?",
        'Hi! How can I help you with the portfolio?',
      ],
      ["Hello, I'm Scar, the developer's dog. Ask me anything.", 'Hello! Ask me anything.'],
      ["hey there I am Scar, David's four-legged sidekick! What's up?", "Hey! What's up?"],
      ["I'm Scar, David's dog. David has built a portfolio.", 'David has built a portfolio.'],
      ['I’m Scar. David builds APIs.', 'David builds APIs.'],
      ["Hi! I'm Scar!  How can I help?", 'Hi! How can I help?'],
      ["Hi! How can I help you today? I'm Scar, David's dog.", 'Hi! How can I help you today?'],
      ["David builds APIs. I'm Scar, his dog! Ask away.", 'David builds APIs. Ask away.'],
    ];
    for (const [reply, expected] of cases) {
      assert.equal(withoutIntroduction(reply, 'Scar', 'Hi'), expected, reply);
    }
  });

  it('never drops a sentence that says more than who the assistant is', () => {
    for (const reply of [
      "I'm Scar, and my human has built three projects: A, B, and C. Want details?",
      "I'm Scar, and David has 5.5 years of TypeScript.",
      "I'm Scar, David's dog — see [[page:about]]. Ask me anything.",
      'David has built a portfolio. I’m Scar, by the way.',
      "David has built a portfolio. I'm Scar, and I love it.",
      "I'm Scar.",
      'Woof!',
    ]) {
      assert.equal(withoutIntroduction(reply, 'Scar', 'What has he built?'), reply, reply);
    }
  });

  it('matches the configured name exactly, with Unicode letters and either apostrophe', () => {
    // A dog named Happy: "I'm happy to help" is not an introduction.
    const happy = "Hi! I'm happy to help with that. David built X.";
    assert.equal(withoutIntroduction(happy, 'Happy', 'Hi'), happy);
    assert.equal(
      withoutIntroduction("I'm Happy, David's dog. Ask away.", 'Happy', 'Hi'),
      'Ask away.',
    );
    assert.equal(
      withoutIntroduction("Hi! I'm Zoë, David's dog. How can I help?", 'Zoë', 'Hi'),
      'Hi! How can I help?',
    );
    const fan = "I'm Zoëy's fan. Next.";
    assert.equal(withoutIntroduction(fan, 'Zoë', 'Hi'), fan);
    assert.equal(
      withoutIntroduction("I'm Scarlett's fan. Next.", 'Scar', 'Hi'),
      "I'm Scarlett's fan. Next.",
    );
    assert.equal(
      withoutIntroduction("I'm O’Malley, David's dog. Ask away.", "O'Malley", 'Hi'),
      'Ask away.',
    );
    assert.equal(
      withoutIntroduction("I'm Mr  Wiggles. Ask away.", 'Mr Wiggles', 'Hi'),
      'Ask away.',
    );
  });

  it('keeps the introduction when the visitor asked about the assistant', () => {
    const reply = "I'm Scar, David's dog. I'm an AI assistant speaking as Scar.";
    for (const question of [
      'Who are you?',
      'who r u',
      "who're you",
      'Hi! What are you?',
      "What's your name?",
      'Are you an AI?',
      'Are you a real dog?',
      'Please introduce yourself',
      'Tell me about yourself',
      'Who is Scar?',
      'tell me about scar',
      "Who's this?",
      'Who am I talking to?',
    ]) {
      assert.ok(asksAboutAssistant(question, 'Scar'), question);
      assert.equal(withoutIntroduction(reply, 'Scar', question), reply, question);
    }
  });

  it('does not mistake other questions for questions about the assistant', () => {
    for (const question of [
      'Hi',
      "What are you able to tell me about David's projects?",
      'What has he built?',
      'Is the scarf project real?',
    ]) {
      assert.ok(!asksAboutAssistant(question, 'Scar'), question);
    }
  });
});
