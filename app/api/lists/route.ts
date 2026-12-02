import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { normalizeListKey } from "@/lib/lists/resolve";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

/**
 * The lists reels can promise (see lib/lists/resolve.ts).
 *
 * GET -> every list of the workspace, with its clicks
 * PUT -> { lists: [{ key, name, url }] } replaces the whole set. Lines with a
 *        key that is neither a "#tag" nor a reel link/shortcode, an empty name
 *        or a URL that is not http(s) are refused with their line number, and
 *        nothing is saved, so a typo never silently drops a list.
 */

export const runtime = "nodejs";

type IncomingList = { key?: unknown; name?: unknown; url?: unknown };

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const [lists, links] = await Promise.all([
    prisma.listLink.findMany({
      where: { workspaceId: context.workspaceId },
      select: { key: true, name: true, url: true, updatedAt: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.trackedLink.findMany({
      where: { workspaceId: context.workspaceId, listKey: { not: null } },
      select: { listKey: true, _count: { select: { clicks: true } } },
    }),
  ]);

  const clicksByKey = new Map<string, number>();
  for (const link of links as Array<{
    listKey: string | null;
    _count: { clicks: number };
  }>) {
    if (!link.listKey) continue;
    clicksByKey.set(
      link.listKey,
      (clicksByKey.get(link.listKey) ?? 0) + link._count.clicks
    );
  }

  return NextResponse.json({
    success: true,
    data: (lists as Array<{ key: string; name: string; url: string }>).map(
      (list) => ({ ...list, clicks: clicksByKey.get(list.key) ?? 0 })
    ),
  });
}

export async function PUT(request: Request) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can edit the lists" },
      { status: 403 }
    );
  }

  let body: { lists?: IncomingList[] };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON" },
      { status: 400 }
    );
  }
  if (!Array.isArray(body.lists)) {
    return NextResponse.json(
      { success: false, error: "Expected { lists: [...] }" },
      { status: 400 }
    );
  }

  const errors: string[] = [];
  const byKey = new Map<string, { key: string; name: string; url: string }>();
  body.lists.forEach((raw, index) => {
    const line = index + 1;
    const key = normalizeListKey(String(raw.key ?? ""));
    const name = String(raw.name ?? "").trim();
    const url = String(raw.url ?? "").trim();
    if (!key) {
      errors.push(`Line ${line}: the key must be a #tag or a reel link`);
      return;
    }
    if (!name) {
      errors.push(`Line ${line}: the name is empty`);
      return;
    }
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("protocol");
      }
    } catch {
      errors.push(`Line ${line}: the link is not a web address`);
      return;
    }
    if (byKey.has(key)) {
      errors.push(`Line ${line}: ${key} is already used on another line`);
      return;
    }
    byKey.set(key, { key, name, url });
  });

  if (errors.length > 0) {
    return NextResponse.json(
      { success: false, error: errors.join("\n") },
      { status: 400 }
    );
  }

  const lists = [...byKey.values()];
  await prisma.$transaction([
    prisma.listLink.deleteMany({
      where: {
        workspaceId: context.workspaceId,
        key: { notIn: lists.map((list) => list.key) },
      },
    }),
    ...lists.map((list) =>
      prisma.listLink.upsert({
        where: {
          workspaceId_key: { workspaceId: context.workspaceId, key: list.key },
        },
        create: { workspaceId: context.workspaceId, ...list },
        update: { name: list.name, url: list.url },
      })
    ),
  ]);

  return NextResponse.json({ success: true, data: { saved: lists.length } });
}
