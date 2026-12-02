import { prisma } from "@/lib/db/client";
import { listNameFromTitle } from "./classify";

/**
 * Keep the Lists page in step with the newsletter, so a new list post is
 * offered to reels without anyone adding it by hand.
 *
 * The publications to follow are the ones the workspace already links to:
 * every origin found in its list URLs is read through Substack's public
 * archive API, and each post not yet listed becomes a list. Weekly issues
 * (Bare Necessities) and paid-only posts are left out: a free list promised
 * in a DM must open without a paywall.
 */

type ArchivePost = {
  slug: string;
  title: string;
  audience?: string;
  type?: string;
};

const SKIP_SLUG = /^bare-necessities/;

export function keyForSlug(slug: string): string {
  return `#${slug.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 40)}`;
}

export function listUrl(origin: string, slug: string): string {
  return `${origin}/p/${slug}?utm_source=instagram&utm_medium=dm&utm_campaign=${slug}`;
}

async function readArchive(origin: string): Promise<ArchivePost[]> {
  const posts: ArchivePost[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 30; page += 1) {
    const url = new URL(`${origin}/api/v1/archive`);
    url.searchParams.set("sort", "new");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetch(url.toString());
    if (!response.ok) throw new Error(`Archive ${origin} ${response.status}`);
    const data = (await response.json()) as {
      posts?: ArchivePost[];
      nextCursor?: string;
    };
    posts.push(...(data.posts ?? []));
    if (!data.nextCursor || !data.posts?.length) break;
    cursor = data.nextCursor;
  }
  return posts;
}

export async function syncListsFromSubstack(): Promise<number> {
  const links = (await prisma.listLink.findMany({
    select: { workspaceId: true, key: true, url: true },
  })) as Array<{ workspaceId: string; key: string; url: string }>;

  const byWorkspace = new Map<string, { origins: Set<string>; urls: string[]; keys: Set<string> }>();
  for (const link of links) {
    const entry = byWorkspace.get(link.workspaceId) ?? {
      origins: new Set<string>(),
      urls: [],
      keys: new Set<string>(),
    };
    try {
      const url = new URL(link.url);
      if (url.pathname.startsWith("/p/")) entry.origins.add(url.origin);
    } catch {
      // A malformed URL only means that list is not used to find a publication.
    }
    entry.urls.push(link.url);
    entry.keys.add(link.key);
    byWorkspace.set(link.workspaceId, entry);
  }

  let added = 0;
  for (const [workspaceId, entry] of byWorkspace) {
    for (const origin of entry.origins) {
      const posts = await readArchive(origin);
      for (const post of posts) {
        if (!post.slug || SKIP_SLUG.test(post.slug)) continue;
        if (post.audience && post.audience !== "everyone") continue;
        if (post.type && post.type !== "newsletter") continue;
        const known = entry.urls.some((url) => url.includes(`/p/${post.slug}`));
        if (known) continue;

        const key = keyForSlug(post.slug);
        if (entry.keys.has(key)) continue;
        const name = await listNameFromTitle(post.title);
        await prisma.listLink.create({
          data: { workspaceId, key, name, url: listUrl(origin, post.slug) },
        });
        entry.keys.add(key);
        entry.urls.push(listUrl(origin, post.slug));
        added += 1;
        console.log(`[Lists] Added ${key} from ${origin}: ${name}`);
      }
    }
  }
  return added;
}
