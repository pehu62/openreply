import { prisma } from "@/lib/db/client";
import { getMediaCaptionAndShortcode } from "@/lib/meta/client";
import { getRedisConnection } from "@/lib/queue/client";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { classifierEnabled, classifyReel } from "./classify";

/**
 * One campaign, many reels, one list per reel.
 *
 * The account publishes several reels a day, each promising a different list,
 * and a campaign per reel is not workable. Instead every reel says which list
 * it promises: a hashtag in its caption ("#ugg") or, for a reel published
 * without one, its shortcode registered on the Lists page. The worker reads
 * the commented reel, finds the list, names it in the opening DM and sends
 * that list's own page after the tap. Anything unmatched falls back to the
 * campaign's own link, as before.
 */

export const DEFAULT_LIST_NAME = "the list from this video";

// When a reel's list is unknown, a message written around {list} cannot be
// filled honestly ("you commented to get the full list", then a homepage).
// These replace the whole message instead, and say where the lists live.
export const FALLBACK_OPENING =
  "Hi {username}, thanks for your comment. Every list from my videos is in the free newsletter. Shall I send you the link?";
export const FALLBACK_REVEAL =
  "Here it is. Every list I have published is in there, newest first.";

/**
 * The message to send: {list} filled with the reel's list, or, without a
 * list, the fallback in place of any message that relies on {list}.
 */
export function messageForList(
  message: string,
  list: { name: string } | null | undefined,
  fallback: string
): string {
  if (list) return renderListName(message, list);
  return /\{list\}/i.test(message) ? fallback : message;
}

export type ListEntry = { key: string; name: string; url: string };

/**
 * Per-reel lists are off unless PER_REEL_LISTS=on.
 *
 * Sending each reel's own list page (2 Dec 2026) raised link clicks but cut
 * newsletter sign-ups from Instagram visitors from about 11% to about 5%:
 * people read the list and left. With this off, every reel falls back to the
 * campaign's own link (the newsletter homepage, subscribe form first) and the
 * honest fallback wording, as before 2 Dec, while the "Yes!" opening stays.
 */
export function perReelListsEnabled(): boolean {
  return process.env.PER_REEL_LISTS?.trim().toLowerCase() === "on";
}

const REEL_URL =
  /instagram\.com\/(?:[^/?#]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/i;

/**
 * Turn what someone typed in the key column into the stored key:
 * a lowercase "#tag", or a reel shortcode (from a pasted reel link or typed
 * as is). Returns null for anything else.
 */
export function normalizeListKey(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;

  const fromUrl = value.match(REEL_URL);
  if (fromUrl) return fromUrl[1];

  if (value.startsWith("#")) {
    const tag = value
      .slice(1)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_]/gu, "");
    return tag ? `#${tag}` : null;
  }

  if (/^[A-Za-z0-9_-]{6,}$/.test(value)) return value;
  return null;
}

/** Every hashtag in a caption, lowercased, in order of appearance. */
export function captionHashtags(caption: string): string[] {
  return [...caption.matchAll(/#([\p{L}\p{N}_]+)/gu)].map(
    (match) => `#${match[1].toLowerCase()}`
  );
}

/**
 * The list a reel promises. A shortcode entry wins, since it was registered
 * for that exact reel; otherwise the first caption hashtag that is a known key.
 */
export function pickList(
  lists: ListEntry[],
  shortcode: string | null,
  caption: string
): ListEntry | null {
  if (shortcode) {
    const forReel = lists.find((list) => list.key === shortcode);
    if (forReel) return forReel;
  }
  for (const tag of captionHashtags(caption)) {
    const tagged = lists.find((list) => list.key === tag);
    if (tagged) return tagged;
  }
  return null;
}

/** Replace {list} with the list's name, or a neutral default without one. */
export function renderListName(
  message: string,
  list: { name: string } | null | undefined
): string {
  return message.replace(/\{list\}/gi, list?.name || DEFAULT_LIST_NAME);
}

// A caption edited to add the hashtag is picked up within this delay.
const MEDIA_CACHE_SECONDS = 600;

type MediaInfo = {
  caption: string;
  shortcode: string | null;
  thumbnailUrl?: string | null;
};

async function mediaCaptionAndShortcode(
  accessToken: string,
  mediaId: string
): Promise<MediaInfo> {
  const cacheKey = `media:caption:${mediaId}`;
  let redis: ReturnType<typeof getRedisConnection> | null = null;
  try {
    redis = getRedisConnection();
    const cached = await redis.get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch {
    redis = null;
  }

  const media = await getMediaCaptionAndShortcode(accessToken, mediaId);
  try {
    await redis?.set(cacheKey, JSON.stringify(media), "EX", MEDIA_CACHE_SECONDS);
  } catch {
    // The cache only saves a Graph call.
  }
  return media;
}

/**
 * The list promised by the reel `mediaId`, or null. Never throws: a list that
 * cannot be resolved must not cost the person their DM, it only means they get
 * the campaign's default link.
 */
export async function resolveListForMedia({
  workspaceId,
  accessToken,
  mediaId,
}: {
  workspaceId: string;
  accessToken: string;
  mediaId: string | null | undefined;
}): Promise<ListEntry | null> {
  if (!perReelListsEnabled() || !mediaId) return null;
  try {
    const lists = await prisma.listLink.findMany({
      where: { workspaceId },
      select: { key: true, name: true, url: true },
    });
    if (lists.length === 0) return null;

    const media = await mediaCaptionAndShortcode(accessToken, mediaId);
    const found = pickList(lists, media.shortcode, media.caption);
    if (found) return found;
    return await recogniseOnce(workspaceId, mediaId, media, lists);
  } catch (error) {
    console.log(
      `[Lists] Could not resolve the list for media ${mediaId}:`,
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

// One attempt per reel: the answer is saved as a list keyed by the reel's
// shortcode (visible and correctable on the Lists page), and a reel the model
// could not place is not asked about again for a week.
const RECOGNISED_TTL_SECONDS = 7 * 24 * 3600;

async function recogniseOnce(
  workspaceId: string,
  mediaId: string,
  media: MediaInfo,
  lists: ListEntry[]
): Promise<ListEntry | null> {
  if (!classifierEnabled() || !media.shortcode) return null;

  const redis = getRedisConnection();
  const claimed = await redis.set(
    `list:recognised:${mediaId}`,
    "1",
    "EX",
    RECOGNISED_TTL_SECONDS,
    "NX"
  );
  if (claimed !== "OK") return null;

  let list: ListEntry | null;
  try {
    list = await classifyReel({
      thumbnailUrl: media.thumbnailUrl ?? null,
      caption: media.caption,
      lists,
    });
  } catch (error) {
    // A failed call (no credit, outage) is not an answer: free the reel so
    // its next comment tries again instead of waiting a week.
    await redis.del(`list:recognised:${mediaId}`);
    throw error;
  }
  console.log(
    `[Lists] Reel ${media.shortcode}: ${list ? `recognised as ${list.key}` : "no list recognised"}`
  );
  if (!list) return null;

  const entry = { key: media.shortcode, name: list.name, url: list.url };
  await prisma.listLink.upsert({
    where: { workspaceId_key: { workspaceId, key: media.shortcode } },
    create: { workspaceId, ...entry },
    update: {},
  });
  return entry;
}

export type ListTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * The campaign's tracked link for one list, created on first use, so clicks
 * are counted per list under the campaign.
 */
export async function trackedLinkForList(
  automation: { id: string; workspaceId: string },
  list: ListEntry
): Promise<ListTrackedLink> {
  const select = { slug: true, label: true, destinationUrl: true } as const;
  const existing = await prisma.trackedLink.findFirst({
    where: {
      automationId: automation.id,
      listKey: list.key,
      destinationUrl: list.url,
    },
    select,
  });
  if (existing) return existing;

  return prisma.trackedLink.create({
    data: {
      workspaceId: automation.workspaceId,
      automationId: automation.id,
      slug: generateTrackedLinkSlug(),
      label: list.name,
      destinationUrl: list.url,
      listKey: list.key,
    },
    select,
  });
}
