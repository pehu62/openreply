import { Worker, type Job } from "bullmq";
import {
  getDMQueue,
  getRedisConnection,
  MESSAGE_JOB_NAME,
  POSTBACK_JOB_NAME,
  FOLLOWUP_JOB_NAME,
  type DmQueueJob,
  type ProcessCommentJob,
  type ProcessMessageJob,
  type ProcessPostbackJob,
  type ProcessFollowUpJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  getUserFollowStatus,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendDirectMessageWithLinkButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithLinkButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { isPermanentSendFailure } from "@/lib/meta/permanent-failures";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import {
  classifyCommentIntent,
  intentGetsList,
  type CommentIntent,
} from "@/lib/comments/intent";
import {
  checkRateLimit,
  releaseDMSlot,
  reserveDMSlot,
} from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";
import {
  FALLBACK_OPENING,
  FALLBACK_REVEAL,
  messageForList,
  renderListName,
  resolveListForMedia,
  trackedLinkForList,
  type ListEntry,
} from "@/lib/lists/resolve";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];

function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

// Meta rejections that a plain-text retry cannot fix: the send was refused for
// the conversation, not for the button template. Retrying as text just burns
// the attempt and — worse — overwrites the real error with a misleading one
// ("invalid for a private reply", because the first attempt already used up the
// comment's single allowed private reply).
const NON_TEMPLATE_REJECTIONS = [
  /outside of allowed window/i,
  /invalid for a private reply/i,
  /requested user cannot be found/i,
];

function isTemplateRejection(error: unknown): boolean {
  if (error instanceof TokenExpiredError || error instanceof RateLimitError) {
    return false;
  }
  const message = error instanceof Error ? error.message : "";
  return !NON_TEMPLATE_REJECTIONS.some((pattern) => pattern.test(message));
}

type WorkerTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * Build the tappable link buttons for a DM. The first link uses the campaign's
 * `linkButtonLabel`; each additional link uses its own stored `label`. Capped at
 * Meta's 3-button limit for a button template.
 */
function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null
): { title: string; url: string }[] {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    url: buildTrackedUrl(link.slug),
    title: (index === 0 ? primaryLabel : link.label) || link.label || "Open link",
  }));
}

/**
 * Fallback text when Meta rejects the button template: render the primary link
 * inline, then append any extra tracked URLs on their own lines so no link is
 * lost.
 */
function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string
): string {
  const base =
    renderMessageWithTracking({ message, commenterName, trackedLinks }) ||
    bodyText;
  const extraUrls = trackedLinks.slice(1).map((link) => buildTrackedUrl(link.slug));
  return extraUrls.length > 0 ? `${base}\n${extraUrls.join("\n")}` : base;
}

/**
 * Stable 0-99 draw from a string.
 *
 * Every per-comment decision below has to survive a retry: a job that runs
 * twice must reach the same conclusion both times, or a comment skipped on the
 * first pass would get answered on the second. A hash of the id does that,
 * where Math.random cannot, and spreads evenly enough across ids to act as a
 * sample of the traffic.
 */
function stableDraw(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 100;
}

/** Whether this particular comment is one of the ones that gets a public reply. */
function shouldPublicReply(commentId: string, ratePercent: number): boolean {
  if (ratePercent >= 100) return true;
  if (ratePercent <= 0) return false;
  return stableDraw(commentId) < ratePercent;
}

/** Pick one wording out of a pool, the same one every time for a given seed. */
function pickVariant(pool: string[], fallback: string, seed: string): string {
  if (pool.length === 0) return fallback;
  return pool[stableDraw(`v:${seed}`) % pool.length];
}

// Label of the second button sent with a list. Meta caps titles at 20.
export const SUBSCRIBE_BUTTON_LABEL = "Get the next ones";

/**
 * The list's link, then the campaign's own link (the newsletter homepage,
 * where the subscribe form sits at the top) as a second button. A list page
 * delivers what was promised but rarely converts; the homepage converts.
 */
function withSubscribeButton(
  listLink: WorkerTrackedLink,
  campaignLinks: WorkerTrackedLink[]
): WorkerTrackedLink[] {
  const home = campaignLinks[0];
  if (!home || home.destinationUrl === listLink.destinationUrl) return [listLink];
  return [listLink, { ...home, label: SUBSCRIBE_BUTTON_LABEL }];
}

type RevealAutomation = {
  dmMessage: string;
  dmMessages: string[];
  linkButtonLabel: string | null;
  trackedLinks: WorkerTrackedLink[];
  instagramAccount: { instagramId: string };
};

/**
 * Deliver a campaign's reveal message as a direct message. Shared by the
 * button-tap (postback) path and the DM keyword-trigger path — both already
 * have an open conversation with the user, so neither uses a private reply.
 */
async function sendRevealDirectMessage(
  accessToken: string,
  automation: RevealAutomation,
  userId: string,
  commenterName: string | null,
  context: string
): Promise<void> {
  const dmText = messageForList(
    pickVariant(automation.dmMessages, automation.dmMessage, userId),
    null,
    FALLBACK_REVEAL
  );
  if (automation.trackedLinks.length === 0) {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithTracking({
        message: dmText,
        commenterName,
        trackedLinks: automation.trackedLinks,
      })
    );
    return;
  }

  // Try button template first; if Meta rejects it, fall back to inline links.
  const bodyText =
    renderMessageWithoutLink({
      message: dmText,
      commenterName,
    }) || "Here's your link:";
  const buttons = buildLinkButtons(
    automation.trackedLinks,
    automation.linkButtonLabel
  );

  try {
    await sendDirectMessageWithLinkButton(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      bodyText,
      buttons
    );
  } catch (buttonError) {
    // A closed messaging window rejects the text retry too, so don't let it
    // overwrite the original error with a misleading one.
    if (!isTemplateRejection(buttonError)) throw buttonError;

    console.log(
      `[DM Worker] Button template rejected in ${context}, falling back to inline link:`,
      formatError(buttonError)
    );
    try {
      await sendDirectMessage(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        buildInlineLinkFallback(
          dmText,
          commenterName,
          automation.trackedLinks,
          bodyText
        )
      );
    } catch {
      throw buttonError;
    }
  }
}

async function processComment(job: Job<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
    originalMediaId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;

  const automations = await prisma.automation.findMany({
    where: {
      // Match campaigns bound to this specific post, plus any-post campaigns.
      // A comment left on an ad carries the ad's own media id, while the
      // campaign is bound to the post the ad was created from, so both ids
      // have to be considered or the comment is dropped without a trace.
      OR: [
        { postId: mediaId },
        ...(originalMediaId ? [{ postId: originalMediaId }] : []),
        { matchAnyPost: true },
      ],
      isActive: true,
      instagramAccount: {
        instagramId: instagramAccountId,
      },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        where: { listKey: null },
        select: {
          slug: true,
          label: true,
          destinationUrl: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  // Read once per comment, and only once a campaign has matched it.
  let intent: CommentIntent | undefined;

  for (const automation of automations) {
    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd;

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already sent but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried.
    if (existingLog?.status === "SKIPPED_PLAN_LIMIT") continue;
    // A deliberate skip is final: nothing was sent and nothing should be.
    if (existingLog?.status === "SKIPPED_DEDUP") continue;
    if (alreadyDmd && (alreadyPublicReplied || !automation.publicReplyEnabled)) {
      continue;
    }

    // One person, one post, one delivery. Someone who comments a second time
    // on the same media — a thank-you in the thread, a follow-up question —
    // already has the DM, so replying again would post another public "check
    // your DMs" and push a duplicate message. Skip the whole leg the first
    // time this comment is seen, and record it so the polling reconciler
    // treats the comment as handled instead of re-enqueueing it every sweep.
    if (!existingLog) {
      const alreadyServed = await prisma.dmLog.findFirst({
        where: {
          automationId: automation.id,
          commenterId,
          mediaId,
          commentId: { not: commentId },
          // A DM that failed but whose public reply posted still counts: the
          // person already has a "check your DMs" under their comment, and a
          // second one on a later comment is exactly what this guard prevents.
          OR: [
            { status: { in: ["SENT", "PENDING"] } },
            { publicReplySentAt: { not: null } },
          ],
        },
        select: { commentId: true },
      });
      if (alreadyServed) {
        await prisma.dmLog.create({
          data: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            instagramAccountId: automation.instagramAccountId,
            commenterId,
            commenterName,
            commentText,
            commentId,
            mediaId,
            matchedKeyword: matchResult.matchedKeyword,
            status: "SKIPPED_DEDUP",
            errorMessage: `Already delivered to this person on this post (comment ${alreadyServed.commentId})`,
          },
        });
        continue;
      }

      // Someone arguing with a pick, asking about sizing or saying thanks did
      // not ask for the list. Answering them with it is what reads as a bot;
      // their comment is kept aside, with no DM and no public reply, so it can
      // be answered by hand.
      intent ??= await classifyCommentIntent(commentText);
      if (!intentGetsList(intent)) {
        await prisma.dmLog.create({
          data: {
            workspaceId: automation.workspaceId,
            automationId: automation.id,
            instagramAccountId: automation.instagramAccountId,
            commenterId,
            commenterName,
            commentText,
            commentId,
            mediaId,
            matchedKeyword: matchResult.matchedKeyword,
            intent,
            status: "SKIPPED_NO_MATCH",
            errorMessage: `Not a request (${intent}): left for a personal answer`,
          },
        });
        continue;
      }
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Ensure a log row exists before the public reply leg (which updates it).
    // Only (re)set PENDING when the DM will actually be attempted, so a prior
    // SENT is never clobbered while we come back just to retry the public reply.
    if (!existingLog) {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          mediaId,
          matchedKeyword: matchResult.matchedKeyword,
          intent: intent ?? null,
          status: "PENDING",
          attempts: job.attemptsMade + 1,
        },
      });
    } else if (needsDm) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "PENDING",
          attempts: job.attemptsMade + 1,
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: null,
        },
      });
    }

    // Public reply leg — decoupled from the DM and posted first so a DM failure
    // (e.g. a non-follower whose messaging is restricted) never suppresses it.
    // Idempotent across retries via publicReplySentAt.
    // A public reply promises a DM. When the hourly budget is already spent —
    // a backlog draining, a reel taking off — that DM will be requeued or
    // dropped, and the promise would be empty. Worse, without this check a
    // queue of several thousand comments posts every one of its public replies
    // at once, because the reply leg runs before the slot is reserved. Reading
    // the counter (rather than reserving) keeps the reply leg free while still
    // bounding it by the send rate.
    const hasSendHeadroom = needsDm
      ? (await checkRateLimit(instagramAccountId)).allowed
      : true;

    const replyPool =
      automation.publicReplyMessages.length > 0
        ? automation.publicReplyMessages
        : automation.publicReplyMessage
          ? [automation.publicReplyMessage]
          : [];
    if (
      automation.publicReplyEnabled &&
      replyPool.length > 0 &&
      shouldPublicReply(commentId, automation.publicReplyRatePercent) &&
      hasSendHeadroom &&
      !existingLog?.publicReplySentAt
    ) {
      try {
        const chosen = pickVariant(replyPool, replyPool[0], commentId);
        const publicReply = renderMessageWithTracking({
          message: chosen,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendCommentReply(accessToken, commentId, publicReply);
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: { publicReplySentAt: new Date(), publicReplyError: null },
        });
      } catch (error) {
        console.error(
          "[DM Worker] Public comment reply failed:",
          formatError(error)
        );
        await prisma.dmLog
          .update({
            where: {
              automationId_commentId: { automationId: automation.id, commentId },
            },
            data: { publicReplyError: formatError(error) },
          })
          .catch(() => {});
      }
    }

    // DM already sent on an earlier pass; the public reply retry above was all
    // this run needed. Don't re-send the DM.
    if (!needsDm) continue;

    // Meta allows exactly ONE private reply per comment, ever — across every
    // campaign. When several campaigns match the same comment (duplicated
    // campaigns, or an any-post campaign overlapping a post-specific one), only
    // the first can deliver; the rest would fail with "The comment is invalid
    // for a private reply". Skip them explicitly instead of burning an API call
    // and logging a failure the user can do nothing about. The public reply
    // above still goes out per campaign — only the DM leg is deduped.
    const privateReplyUsedBy = await prisma.dmLog.findFirst({
      where: {
        commentId,
        status: "SENT",
        automationId: { not: automation.id },
      },
      select: { automation: { select: { name: true } } },
    });
    if (privateReplyUsedBy) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "SKIPPED_DEDUP",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Another campaign (${privateReplyUsedBy.automation?.name ?? "unknown"}) already sent the one private reply Instagram allows for this comment`,
        },
      });
      continue;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let rateLimit;
    try {
      rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await getDMQueue().add(
          "process-comment",
          {
            ...job.data,
            requeueAttempt: requeueAttempt + 1,
          },
          {
            delay: rateLimit.requeueDelayMs,
            jobId: `comment_${instagramAccountId}_${commentId}_retry_${requeueAttempt + 1}`,
          }
        );
        continue;
      }
    }

    // One wording per person, drawn from the campaign's variants and stable
    // across retries.
    let dmText = pickVariant(
      automation.dmMessages,
      automation.dmMessage,
      commenterId
    );

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    const useOpeningDm =
      automation.openingDmEnabled &&
      !automation.openingDmAwaitsReply &&
      Boolean(automation.openingDmMessage) &&
      Boolean(automation.openingDmButtonLabel);

    // Question-first opening: a plain question, no button, no link. Meta lets a
    // private reply be followed by a second message only once the person
    // answers, so the link is owed until they do (see deliverOwedLink).
    const askFirst =
      automation.openingDmEnabled &&
      automation.openingDmAwaitsReply &&
      (automation.openingDmMessages.length > 0 ||
        Boolean(automation.openingDmMessage?.trim()));

    // The list this reel promises, read from its caption or registered for
    // it. Named in the opening DM and carried in the button's payload so the
    // tap sends that list; null means the campaign's default link.
    const list: ListEntry | null = askFirst
      ? null
      : await resolveListForMedia({
          workspaceId: automation.workspaceId,
          accessToken,
          mediaId,
        });
    dmText = messageForList(dmText, list, FALLBACK_REVEAL);
    let linksForThisComment = automation.trackedLinks;
    if (list && !useOpeningDm) {
      try {
        linksForThisComment = withSubscribeButton(
          await trackedLinkForList(automation, list),
          automation.trackedLinks
        );
      } catch (error) {
        console.log(
          "[DM Worker] List link unavailable, using the campaign link:",
          formatError(error)
        );
      }
    }
    const tapPayload = (prefix: "reveal" | "followcheck") =>
      list && mediaId
        ? `${prefix}:${automation.id}:${mediaId}`
        : `${prefix}:${automation.id}`;

    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let sendFollowPrompt = false;
    if (automation.requireFollow && !useOpeningDm && !askFirst) {
      const alreadyFollows = await getUserFollowStatus(accessToken, commenterId);
      sendFollowPrompt = alreadyFollows !== true;
    }

    try {
      if (askFirst) {
        const question = pickVariant(
          automation.openingDmMessages,
          automation.openingDmMessage ?? "",
          commenterId
        );
        await sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          renderMessageWithoutLink({
            message: renderListName(question, null),
            commenterName,
          })
        );
      } else if (useOpeningDm) {
        const openingText = renderMessageWithTracking({
          message: messageForList(
            pickVariant(
              automation.openingDmMessages,
              automation.openingDmMessage as string,
              commenterId
            ),
            list,
            FALLBACK_OPENING
          ),
          commenterName,
          trackedLinks: [],
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          openingText,
          automation.openingDmButtonLabel as string,
          automation.requireFollow
            ? tapPayload("followcheck")
            : tapPayload("reveal")
        );
      } else if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
          commenterName,
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          tapPayload("followcheck")
        );
      } else if (linksForThisComment.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline links.
        const bodyText =
          renderMessageWithoutLink({
            message: dmText,
            commenterName,
          }) || "Here's your link:";
        const buttons = buildLinkButtons(
          linksForThisComment,
          automation.linkButtonLabel
        );

        try {
          await sendPrivateReplyWithLinkButton(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            bodyText,
            buttons
          );
        } catch (buttonError) {
          // Only a template rejection is worth retrying as text. Anything else
          // (closed window, comment already replied to) fails the same way and
          // would replace the real error with a misleading one.
          if (!isTemplateRejection(buttonError)) throw buttonError;

          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            dmText,
            commenterName,
            linksForThisComment,
            bodyText
          );
          try {
            await sendPrivateReply(
              accessToken,
              automation.instagramAccount.instagramId,
              commentId,
              fallbackMessage
            );
          } catch {
            // The first attempt consumed the comment's single private reply, so
            // this one reports "invalid for a private reply" no matter what the
            // underlying problem was. Surface the original rejection instead.
            throw buttonError;
          }
        }
      } else {
        const dmMessage = renderMessageWithTracking({
          message: dmText,
          commenterName,
          trackedLinks: linksForThisComment,
        });
        await sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          dmMessage
        );
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
          awaitingReply: askFirst,
        },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      // The hourly slot stays spent whenever Meta was actually called, whatever
      // it answered. Meta throttles on calls attempted, not on messages
      // delivered, so a budget that only counts successes is not a budget: a
      // run of refusals would hand every slot straight back and let the worker
      // attempt as fast as it can loop, which is how an account ends up rate
      // limited out of the sends that would have worked. Only a failure on our
      // side of the call returns the slot.
      if (rateLimit.reserved && !(error instanceof MetaApiError)) {
        try {
          await releaseDMSlot(instagramAccountId);
        } catch {
          // Best effort: a slot that stays reserved only costs throughput.
        }
      }

      const permanent = isPermanentSendFailure(error);
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });

      // A dead end is recorded, not retried: the queue would ask three more
      // times and the sweep would bring it back every five minutes, all for
      // the same refusal. Meta saying "rate limited" is not a dead end, but
      // retrying it immediately is what sustains the throttle, so that one is
      // left for a later sweep too.
      if (permanent || error instanceof RateLimitError) {
        console.log(
          `[DM Worker] Not retrying ${commentId}: ${formatError(error)}`
        );
        continue;
      }

      throw error;
    }
  }
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) return;
  // `reveal:<automationId>` or, when the reel promised a list,
  // `reveal:<automationId>:<mediaId>`.
  const [automationId, payloadMediaId] = payload
    .slice(isFollowCheck ? "followcheck:".length : "reveal:".length)
    .split(":");

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        where: { listKey: null },
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    if (existingReveal?.status === "SENT") return;
  }

  // Personalize {username} from the opening DM log for this user, if present.
  const openingLog = await prisma.dmLog.findFirst({
    where: { automationId: automation.id, commenterId: userId },
    select: { commenterName: true },
  });
  const commenterName = openingLog?.commenterName ?? null;

  // The reel the person commented on. Carried in the button payload; a read
  // fallback has no payload of its own, so it takes their latest comment.
  let mediaId: string | null = payloadMediaId || null;
  if (!mediaId) {
    const lastComment = await prisma.dmLog.findFirst({
      where: {
        automationId: automation.id,
        commenterId: userId,
        mediaId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { mediaId: true },
    });
    mediaId = lastComment?.mediaId ?? null;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. Following, or
  // unverifiable (null), falls through and delivers the link — fail-open so a
  // real follower is never trapped.
  if ((isFollowCheck || fallback) && automation.requireFollow) {
    const follows = await getUserFollowStatus(accessToken, userId);
    if (follows === false) {
      if (fallback) return;
      const promptText = renderMessageWithoutLink({
        message:
          automation.followPromptMessage ||
          "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
        commenterName,
      });
      try {
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          promptText,
          automation.followPromptButtonLabel || "i'm following",
          mediaId
            ? `followcheck:${automation.id}:${mediaId}`
            : `followcheck:${automation.id}`
        );
      } catch (error) {
        console.log(
          "[DM Worker] Failed to re-send follow prompt:",
          formatError(error)
        );
      }
      return;
    }
  }

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      update: { status: "SKIPPED_PLAN_LIMIT" },
    });
    return;
  }

  // Send the list this reel promised, under its own tracked link. Without
  // one, the campaign's own link and wording, as before.
  const list = await resolveListForMedia({
    workspaceId: automation.workspaceId,
    accessToken,
    mediaId,
  });
  let revealAutomation = automation;
  if (list) {
    try {
      revealAutomation = {
        ...automation,
        trackedLinks: withSubscribeButton(
          await trackedLinkForList(automation, list),
          automation.trackedLinks
        ),
        dmMessage: renderListName(automation.dmMessage, list),
        dmMessages: automation.dmMessages.map((message: string) =>
          renderListName(message, list)
        ),
      };
    } catch (error) {
      console.log(
        "[DM Worker] List link unavailable, sending the campaign link:",
        formatError(error)
      );
    }
  }

  try {
    await sendRevealDirectMessage(
      accessToken,
      revealAutomation,
      userId,
      commenterName,
      "postback"
    );
    // Optional appreciation follow-up: once the link has been delivered, send a
    // short thank-you. It is scheduled as its own delayed job so it can go out
    // some minutes later (followUpDelayMinutes) rather than immediately. The
    // deterministic job id dedupes repeat button taps to one follow-up per user.
    if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
      const delayMs =
        Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000;
      await getDMQueue().add(
        FOLLOWUP_JOB_NAME,
        {
          instagramAccountId: automation.instagramAccount.instagramId,
          userId,
          automationId: automation.id,
          commenterName,
        },
        {
          delay: delayMs,
          jobId: `followup_${automation.id}_${userId}`,
        }
      );
    }
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);

    // The read fallback is speculative: it only runs when the user read the
    // opening DM and never tapped the button, which means they never messaged
    // us, which means the 24-hour window is closed and Meta rejects the send
    // ("outside of allowed window"). That is the expected outcome here, not a
    // failure the user can act on — so don't log it as FAILED and don't retry
    // it against a window that cannot reopen on its own. It still delivers in
    // the case that does work: the user replied by typing instead of tapping.
    if (fallback) {
      console.log(
        "[DM Worker] Read fallback not delivered (messaging window closed):",
        formatError(error)
      );
      return;
    }

    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "FAILED",
        errorMessage: formatError(error),
      },
      update: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
}

/**
 * Send the scheduled appreciation follow-up. Runs after its delay elapses.
 * Best-effort: if the message can't be delivered (e.g. the 24-hour messaging
 * window closed because the delay was long), it is logged, not retried forever.
 */
async function processFollowUp(job: Job<ProcessFollowUpJob>): Promise<void> {
  const { instagramAccountId, userId, automationId, commenterName } = job.data;

  const automation = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true },
    include: { instagramAccount: true },
  });

  if (
    !automation ||
    !automation.followUpEnabled ||
    !automation.followUpMessage?.trim() ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  try {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithoutLink({
        message: automation.followUpMessage,
        commenterName: commenterName ?? null,
      })
    );
  } catch (error) {
    console.log(
      "[DM Worker] Failed to send follow-up message:",
      formatError(error)
    );
  }
}

// How long a question-first opening keeps its link on offer. An answer a week
// later still gets it; beyond that, a DM from the same person is almost
// certainly about something else, and a link out of nowhere would be odd.
const OWED_LINK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Send the link owed to someone who was asked a question first.
 *
 * With a question-first campaign the private reply asks which list the person
 * is after and carries no link. Meta allows nothing more after a private reply
 * until the person writes back, so their answer, whatever it says, is what
 * releases the link. Every question still pending for that person on the same
 * campaign is settled by the one answer: one link, not one per reel they
 * commented on.
 *
 * The claim is a single conditional update (awaitingReply true to false), so
 * two messages sent in quick succession cannot both trigger the link. If the
 * send fails, the claim is put back and the job retries.
 *
 * Returns the campaigns that were served, so the keyword trigger does not
 * answer the same message a second time.
 */
async function deliverOwedLink(
  instagramAccountId: string,
  senderId: string
): Promise<Set<string>> {
  const served = new Set<string>();

  const owed = await prisma.dmLog.findMany({
    where: {
      commenterId: senderId,
      awaitingReply: true,
      dmSentAt: { gte: new Date(Date.now() - OWED_LINK_WINDOW_MS) },
      // Not filtered on openingDmAwaitsReply: a campaign switched away from
      // question-first still owes the link to everyone it already asked.
      automation: {
        isActive: true,
        instagramAccount: { instagramId: instagramAccountId },
      },
    },
    orderBy: { dmSentAt: "desc" },
    select: { id: true, automationId: true, commenterName: true },
  });
  if (owed.length === 0) return served;

  const byAutomation = new Map<string, typeof owed>();
  for (const log of owed) {
    const list = byAutomation.get(log.automationId) ?? [];
    list.push(log);
    byAutomation.set(log.automationId, list);
  }

  for (const [automationId, logs] of byAutomation) {
    const ids = logs.map((l) => l.id);
    const claimed = await prisma.dmLog.updateMany({
      where: { id: { in: ids }, awaitingReply: true },
      data: { awaitingReply: false },
    });
    if (claimed.count === 0) continue;
    served.add(automationId);

    const automation = await prisma.automation.findFirst({
      where: { id: automationId, isActive: true },
      include: {
        instagramAccount: true,
        workspace: true,
        trackedLinks: {
          where: { listKey: null },
          select: { slug: true, label: true, destinationUrl: true },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!automation?.instagramAccount.accessToken) continue;

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      continue;
    }

    const commenterName = logs[0].commenterName ?? null;
    const dedupeId = `reveal:${senderId}`;
    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.updateMany({
        where: { id: { in: ids } },
        data: { awaitingReply: true },
      });
      continue;
    }

    try {
      await sendRevealDirectMessage(
        accessToken,
        automation,
        senderId,
        commenterName,
        "reply"
      );
      // The answer opened a 24-hour window, which is what makes a later
      // follow-up possible at all, so it rides on the same rule as a button tap.
      if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
        const delayMs =
          Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000;
        await getDMQueue().add(
          FOLLOWUP_JOB_NAME,
          {
            instagramAccountId: automation.instagramAccount.instagramId,
            userId: senderId,
            automationId: automation.id,
            commenterName,
          },
          { delay: delayMs, jobId: `followup_${automation.id}_${senderId}` }
        );
      }
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: { automationId: automation.id, commentId: dedupeId },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId: senderId,
          commenterName,
          commentText: "(answered the opening question)",
          commentId: dedupeId,
          status: "SENT",
          dmSentAt: new Date(),
        },
        update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
      await prisma.dmLog.updateMany({
        where: { id: { in: ids } },
        data: { awaitingReply: true },
      });
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: { automationId: automation.id, commentId: dedupeId },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId: senderId,
          commenterName,
          commentText: "(answered the opening question)",
          commentId: dedupeId,
          status: "FAILED",
          errorMessage: formatError(error),
        },
        update: { status: "FAILED", errorMessage: formatError(error) },
      });
      throw error;
    }
  }

  return served;
}

/**
 * Reply to an inbound DM whose text matches a campaign's keywords.
 *
 * The user has messaged us, so the conversation is already open: this path
 * skips the opening DM (which exists to work around private-reply limits from
 * comments) and delivers the reveal directly, honouring the follow gate.
 * Dedup is per inbound message id, so each message triggers at most one reply.
 */
async function processMessage(job: Job<ProcessMessageJob>): Promise<void> {
  const { instagramAccountId, messageId, messageText, senderId, storyId } =
    job.data;

  const alreadyAnswered = await deliverOwedLink(instagramAccountId, senderId);

  const automations = await prisma.automation.findMany({
    where: {
      dmTriggerEnabled: true,
      isActive: true,
      instagramAccount: { instagramId: instagramAccountId },
      // A campaign narrowed to story replies only sees story replies; the
      // others see every inbound DM, story replies included.
      ...(storyId ? {} : { storyReplyOnly: false }),
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        where: { listKey: null },
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  const dedupeId = `dm:${messageId}`;

  for (const automation of automations) {
    if (alreadyAnswered.has(automation.id)) continue;
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          messageText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) continue;

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });

    // Already replied to this message (or deliberately skipped it) — a retry
    // of the job must not send a second DM.
    if (
      existingLog?.status === "SENT" ||
      existingLog?.status === "SKIPPED_PLAN_LIMIT" ||
      existingLog?.status === "SKIPPED_DEDUP"
    ) {
      continue;
    }

    const logBase = {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      instagramAccountId: automation.instagramAccountId,
      commenterId: senderId,
      commentText: messageText,
      commentId: dedupeId,
      // For a story reply, the story stands in for the media: one delivery per
      // person per story, however many times they reply to it.
      mediaId: storyId ?? null,
      matchedKeyword: matchResult.matchedKeyword,
    };

    if (storyId && !existingLog) {
      const alreadyServed = await prisma.dmLog.findFirst({
        where: {
          automationId: automation.id,
          commenterId: senderId,
          mediaId: storyId,
          commentId: { not: dedupeId },
          status: { in: ["SENT", "PENDING"] },
        },
        select: { commentId: true },
      });
      if (alreadyServed) {
        await prisma.dmLog.create({
          data: {
            ...logBase,
            status: "SKIPPED_DEDUP",
            errorMessage: `Already delivered to this person for this story (${alreadyServed.commentId})`,
          },
        });
        continue;
      }
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Reuse a name captured on an earlier interaction so {username} still
    // renders — the messages webhook carries only the sender's IGSID.
    const priorLog = await prisma.dmLog.findFirst({
      where: { automationId: automation.id, commenterId: senderId },
      select: { commenterName: true },
    });
    const commenterName = priorLog?.commenterName ?? null;

    // Follow gate: anyone not confirmed as a follower gets the prompt instead of
    // the link, with the same `followcheck:` button that re-verifies on tap.
    // `null` (unverifiable) prompts too — this is first contact, exactly like a
    // comment, so it follows processComment's fail-closed rule rather than the
    // postback path's fail-open one. Fail-open is only safe after a tap, where
    // the user has already claimed to follow; here it would hand the link to
    // anyone whose status the API happens not to resolve.
    let sendFollowPrompt = false;
    if (automation.requireFollow) {
      const follows = await getUserFollowStatus(accessToken, senderId);
      sendFollowPrompt = follows !== true;
    }

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
        update: {
          status: "SKIPPED_PLAN_LIMIT",
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    try {
      if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            "Almost there! Follow me and tap the button below to grab your link 💛",
          commenterName,
        });
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          senderId,
          promptText,
          automation.followPromptButtonLabel || "I'm following ✅",
          `followcheck:${automation.id}`
        );
      } else {
        await sendRevealDirectMessage(
          accessToken,
          automation,
          senderId,
          commenterName,
          "message trigger"
        );

        // The link has been delivered, so the appreciation follow-up applies
        // here exactly as it does after a button tap. Not scheduled behind the
        // follow prompt — no link went out yet in that branch.
        if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
          await getDMQueue().add(
            FOLLOWUP_JOB_NAME,
            {
              instagramAccountId: automation.instagramAccount.instagramId,
              userId: senderId,
              automationId: automation.id,
              commenterName,
            },
            {
              delay: Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000,
              jobId: `followup_${automation.id}_${senderId}`,
            }
          );
        }
      }

      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "SENT",
          dmSentAt: new Date(),
        },
        update: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId: dedupeId,
          },
        },
        create: {
          ...logBase,
          commenterName,
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
        update: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }
  }
}

async function processJob(job: Job<DmQueueJob>): Promise<void> {
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  if (job.name === FOLLOWUP_JOB_NAME) {
    return processFollowUp(job as Job<ProcessFollowUpJob>);
  }
  if (job.name === MESSAGE_JOB_NAME) {
    return processMessage(job as Job<ProcessMessageJob>);
  }
  return processComment(job as Job<ProcessCommentJob>);
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId = job?.data.instagramAccountId;
    const commentId =
      job && "commentId" in job.data ? job.data.commentId : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>(
    "dm-processing",
    processJob,
    {
      connection: getRedisConnection(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}

