import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { ChatLink, ChatMessageResponse } from '@portfolio/shared-types';
import { ApiException } from '../../common/api-exception.js';
import { API_CONFIG, type ApiConfig, type ChatConfig } from '../../config/api-config.js';
import { ApiMetrics } from '../../metrics/api-metrics.js';
import {
  AI_PROVIDER,
  AiDisabledError,
  type AiMessage,
  AiOverloadedError,
  type AiProvider,
  AiUnavailableError,
} from '../ai/ai-provider.js';
import { profile } from '@portfolio/project-registry';
import { DEFAULT_AI_TIMEOUT_MS } from '../ai/openai-compatible.provider.js';
import {
  CHAT_SESSION_STORE,
  type ChatSession,
  type ChatSessionStore,
  type ChatTurn,
} from './chat-session.store.js';
import { newSessionId } from './chat-cookie.js';
import { buildPrompt, ownerFirstName, RETRIEVAL_LIMIT, retrievalQuery } from './chat-prompt.js';
import { KNOWLEDGE_BASE, type KnowledgeBase } from './knowledge-base.js';
import {
  AI_CONCURRENCY,
  AiCapacityError,
  type AiConcurrencyLimiter,
  RATE_LIMITER,
  type RateLimiter,
} from './limits.js';
import {
  MESSAGE_GUARD,
  type MessageGuard,
  type ScreenedMessage,
  ScreeningUnavailableError,
} from './message-guard.js';
import { MAX_REPLY_LINKS, resolveNavigationLinks } from './navigation-links.js';
import { withoutEmoji } from './reply-emoji.js';
import { withoutIntroduction } from './reply-introduction.js';
import {
  CHALLENGE_REPLAY_STORE,
  type ChallengeReplayStore,
  ChallengeUnavailableError,
  SESSION_CHALLENGE,
  type ChallengeVerdict,
  type SessionChallenge,
} from './session-challenge.js';

/** What the assistant calls the portfolio's owner: their first name, from the profile. */
const OWNER_FIRST_NAME = ownerFirstName(profile.name);

/** Conversations live for 24 hours (security.md). */
export const CHAT_SESSION_TTL_SECONDS = 24 * 60 * 60;
/** A global AI slot outlives one AI call (timeout plus margin), so a live holder never loses it. */
export const AI_LEASE_MS = DEFAULT_AI_TIMEOUT_MS + 15_000;
const HOUR_SECONDS = 60 * 60;
const MAX_OUTPUT_TOKENS = 400;
/** History kept in Redis. */
const STORED_HISTORY_MAX_TURNS = 20;
/**
 * Sent (and stored) instead of a model reply that was withheld, or that is empty once invalid
 * markers are removed.
 */
export const FALLBACK_REPLY =
  "Sorry, I couldn't put together an answer to that. Try asking about a specific project.";

const busy = () =>
  new ApiException(
    HttpStatus.CONFLICT,
    'chat_busy',
    'A reply is still being generated for this chat. Try again in a moment.',
  );

const sessionRequired = () =>
  new ApiException(
    HttpStatus.UNAUTHORIZED,
    'chat_session_required',
    'Start a chat session first; the previous one may have expired.',
  );

const rateLimited = (retryAfterSeconds: number) =>
  new ApiException(
    HttpStatus.TOO_MANY_REQUESTS,
    'rate_limited',
    'Too many chat requests. Try again later.',
    retryAfterSeconds,
  );

const messageRejected = () =>
  new ApiException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'message_rejected',
    "The assistant can't answer that message. Ask about the developer's projects, skills, or experience.",
  );

const tooLongToCheck = () =>
  new ApiException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'message_too_long',
    'That message is too long to check. Try a shorter question.',
  );

const aiDisabled = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'ai_disabled',
    'The assistant is not available on this deployment.',
  );

const aiBusy = (retryAfterSeconds?: number) =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'ai_overloaded',
    'The assistant is busy. Try again shortly.',
    retryAfterSeconds,
  );

/** AI and capacity errors as client-safe API errors; anything else passes through unchanged. */
function toApiError(error: unknown): unknown {
  if (error instanceof AiCapacityError) return aiBusy(error.retryAfterSeconds);
  if (error instanceof AiOverloadedError) return aiBusy();
  if (error instanceof AiDisabledError) return aiDisabled();
  if (error instanceof AiUnavailableError) {
    return new ApiException(
      HttpStatus.SERVICE_UNAVAILABLE,
      'ai_unavailable',
      'The assistant is temporarily unavailable.',
    );
  }
  return error;
}

/** One counted quota hit: its key and the window it was counted in. */
interface QuotaHit {
  readonly key: string;
  readonly window: string;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger('ChatService');
  private readonly limits: ChatConfig;
  /** The session lock must outlast screening, queueing for a slot, and the AI call itself. */
  private readonly lockTtlMs: number;
  /** `Retry-After` for a full queue or unfinished screening: about one queue wait. */
  private readonly retryAfterSeconds: number;

  constructor(
    @Inject(CHAT_SESSION_STORE) private readonly store: ChatSessionStore,
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    @Inject(RATE_LIMITER) private readonly rateLimiter: RateLimiter,
    @Inject(AI_CONCURRENCY) private readonly concurrency: AiConcurrencyLimiter,
    @Inject(KNOWLEDGE_BASE) private readonly knowledge: KnowledgeBase,
    @Inject(MESSAGE_GUARD) private readonly guard: MessageGuard,
    @Inject(SESSION_CHALLENGE) private readonly challenge: SessionChallenge,
    @Inject(CHALLENGE_REPLAY_STORE) private readonly challengeReplay: ChallengeReplayStore,
    @Inject(API_CONFIG) config: ApiConfig,
    private readonly metrics: ApiMetrics,
  ) {
    this.limits = config.chat;
    // Screening has two budgets: waiting for the classifier, then scoring (P7-08).
    const screeningMs =
      config.chat.guard.kind === 'classifier' ? 2 * config.chat.guard.timeoutMs : 0;
    this.lockTtlMs = screeningMs + config.chat.queueWaitMs + AI_LEASE_MS;
    this.retryAfterSeconds = Math.ceil(config.chat.queueWaitMs / 1_000) || 1;
  }

  /**
   * Counts a hit and throws `429 rate_limited` once the window's limit is passed. Returns what a
   * refund needs to take back exactly this hit.
   */
  private async enforce(key: string, limit: number, windowSeconds: number): Promise<QuotaHit> {
    const result = await this.rateLimiter.hit(key, limit, windowSeconds);
    if (!result.allowed) throw rateLimited(result.retryAfterSeconds);
    return { key, window: result.window };
  }

  async createSession(
    clientBucket: string,
    token: string | undefined,
    requestId: string,
  ): Promise<{ sessionId: string; session: ChatSession }> {
    // Don't hand out sessions for a chat that can't answer.
    if (!this.ai.enabled) throw aiDisabled();
    await this.enforce(`ip:${clientBucket}:sessions`, this.limits.ipSessionsPerHour, HOUR_SECONDS);
    // Failed attempts cost quota too, and rate-limited requests never call Siteverify.
    const reasons = await this.challengeRejection(token, requestId);
    if (reasons !== undefined) {
      // Why, for operators: Siteverify codes or a mismatch, never the token itself.
      this.logger.warn({ message: 'Chat session challenge rejected', reasons, requestId });
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'challenge_failed',
        'Complete a new verification challenge to start a chat.',
      );
    }
    const sessionId = newSessionId();
    const session = await this.store.create(sessionId, CHAT_SESSION_TTL_SECONDS);
    return { sessionId, session };
  }

  /** Reasons the token can't start a session, or undefined when it can (and is now claimed). */
  private async challengeRejection(
    token: string | undefined,
    requestId: string,
  ): Promise<readonly string[] | undefined> {
    if (token === undefined) return ['missing-token'];
    let verdict: ChallengeVerdict;
    try {
      verdict = await this.challenge.verify(token);
    } catch (error) {
      if (!(error instanceof ChallengeUnavailableError)) throw error;
      this.logger.warn({ message: 'Chat session challenge unavailable', requestId });
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'challenge_unavailable',
        'Verification is temporarily unavailable. Try again with a new challenge.',
      );
    }
    if (!verdict.verified) return verdict.reasons;
    return (await this.challengeReplay.claim(token)) ? undefined : ['replayed'];
  }

  async sendMessage(
    sessionId: string | undefined,
    message: string,
    clientBucket: string,
    signal: AbortSignal,
    requestId: string,
  ): Promise<ChatMessageResponse> {
    if (sessionId === undefined) throw sessionRequired();
    if (!this.ai.enabled) throw aiDisabled();
    // Check existence before locking, so unknown IDs never create lock keys.
    if ((await this.store.load(sessionId)) === undefined) throw sessionRequired();

    const lockToken = randomUUID();
    if (!(await this.store.acquireLock(sessionId, lockToken, this.lockTtlMs))) throw busy();

    try {
      // Re-read under the lock: the history may have changed since the first read.
      const session = await this.store.load(sessionId);
      if (session === undefined) throw sessionRequired();

      // A full AI queue turns the message away first, so overload costs neither quota nor
      // screening (P7-08). Advisory: `generate()` still takes the slot for real.
      if (!(await this.concurrency.hasCapacity())) throw aiBusy(this.retryAfterSeconds);

      // Quotas count messages that would reach the model (not 409s or 401s); `generate()` and
      // `screen()` say which 503s are refunded.
      const quota = [
        await this.enforce(
          `ip:${clientBucket}:messages`,
          this.limits.ipMessagesPerHour,
          HOUR_SECONDS,
        ),
        await this.enforce(
          `session:${sessionId}:messages`,
          this.limits.sessionMessageLimit,
          CHAT_SESSION_TTL_SECONDS,
        ),
      ];

      // Screened after the quotas on purpose: rejected attempts cost quota, so the screen can't
      // be probed for free. Only the screened text reaches retrieval, the model, and history.
      const screened = await this.screen(message, quota, requestId);
      if (!screened.allowed) {
        this.logger.warn({ message: 'Chat message rejected', reason: screened.reason, requestId });
        throw messageRejected();
      }
      const question = screened.message;

      const query = retrievalQuery(session.history, question);
      const snippets = this.knowledge.search(query, RETRIEVAL_LIMIT);
      const messages = buildPrompt(
        snippets,
        session.history,
        question,
        this.limits.assistantName,
        OWNER_FIRST_NAME,
      );
      const { reply, links } = this.screenReply(
        requestId,
        query,
        question,
        await this.generate(messages, signal, quota),
      );

      const history = [
        ...session.history,
        { role: 'user', content: question },
        { role: 'assistant', content: reply },
      ] satisfies ChatTurn[];
      await this.store.saveHistory(sessionId, {
        expiresAt: session.expiresAt,
        history: history.slice(-STORED_HISTORY_MAX_TURNS),
      });
      return { reply, links };
    } finally {
      await this.store.releaseLock(sessionId, lockToken);
    }
  }

  /**
   * Markers become validated links, then emoji are removed (the voice rules forbid them, but
   * small models add them anyway), from link titles too, and so is an opening self-introduction
   * the visitor didn't ask for (the chat window already greets them in the assistant's name). Both steps change text, which can join
   * markup that wasn't there (`<🐶portfolio_data>`, `<[[x:y]]/portfolio_data>`) or split markup
   * that was, so the guard screens the raw reply and the final form that is sent and stored.
   * Withheld or empty replies become `FALLBACK_REPLY`, without links. A reply that explains how
   * something works without the note's marker still links the note it drew on, and one about the
   * owner the profile page (`sourceFor`).
   */
  private screenReply(
    requestId: string,
    query: string,
    question: string,
    raw: string,
  ): ChatMessageResponse {
    const resolved = resolveNavigationLinks(raw, this.knowledge);
    const reply = withoutIntroduction(
      withoutEmoji(resolved.reply),
      this.limits.assistantName,
      question,
    );
    const rejection =
      this.guard.screenReply(raw) ?? (reply === raw ? undefined : this.guard.screenReply(reply));
    if (rejection !== undefined) {
      this.logger.warn({ message: 'Chat reply withheld', reason: rejection, requestId });
      return { reply: FALLBACK_REPLY, links: [] };
    }
    if (reply === '') return { reply: FALLBACK_REPLY, links: [] };
    return { reply, links: this.withSource(resolved.links, query, reply) };
  }

  private withSource(links: readonly ChatLink[], query: string, reply: string): ChatLink[] {
    if (links.length >= MAX_REPLY_LINKS || links.some((link) => link.kind === 'doc')) {
      return [...links];
    }
    const source = this.knowledge.sourceFor(query, RETRIEVAL_LIMIT, reply);
    // The reply may already link that page by its marker: links stay de-duplicated.
    const known = links.some((link) => link.kind === source?.kind && link.slug === source.slug);
    return source === undefined || known ? [...links] : [...links, source];
  }

  /**
   * Screens a message. Without a complete screening it never reaches the model (P7-08, ADR
   * 0003). Scoring itself ran out of its own budget: `422 message_too_long`, charged, since
   * retrying the same text would time out again and the CPU was spent. Anything else (the
   * classifier's queue was full, the wait in it ran out, or the model failed) is `503
   * ai_overloaded`, refunded: other people's messages or a server fault were in the way.
   */
  private async screen(
    message: string,
    quota: readonly QuotaHit[],
    requestId: string,
  ): Promise<ScreenedMessage> {
    try {
      return await this.guard.screenMessage(message);
    } catch (error) {
      if (!(error instanceof ScreeningUnavailableError)) throw error;
      const { reason, started } = error;
      const log = {
        message: 'Message refused: classifier gave no score',
        reason,
        started,
        requestId,
      };
      if (reason === 'error') this.logger.error(log);
      else this.logger.warn(log);
      this.metrics.countScreeningRefusal(reason, started);
      if (reason === 'timeout' && started) throw tooLongToCheck();
      await this.refund(quota);
      throw aiBusy(this.retryAfterSeconds);
    }
  }

  private async refund(quota: readonly QuotaHit[]): Promise<void> {
    await Promise.allSettled(quota.map(({ key, window }) => this.rateLimiter.refund(key, window)));
  }

  /**
   * One completion within global capacity. Overload becomes `503 ai_overloaded`, never a hang;
   * typed provider errors become client-safe codes without upstream text. The quota is refunded
   * only when the request certainly used no capacity: an immediate queue-full rejection, or AI
   * switched off. Anything that waited out the queue or reached the provider counts, including a
   * provider "busy": it may follow a long generation, and refunding even quick ones would let a
   * client hammer an overloaded upstream for free.
   */
  private async generate(
    messages: AiMessage[],
    signal: AbortSignal,
    quota: readonly QuotaHit[],
  ): Promise<string> {
    try {
      const completion = await this.concurrency.run(
        () => this.ai.complete({ messages, maxOutputTokens: MAX_OUTPUT_TOKENS }, signal),
        signal,
      );
      return completion.content;
    } catch (error) {
      if ((error instanceof AiCapacityError && !error.waited) || error instanceof AiDisabledError) {
        await this.refund(quota);
      }
      throw toApiError(error);
    }
  }
}
