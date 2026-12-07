import { describe, it, expect, vi, afterEach } from "vitest";

const { findMany } = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("@/lib/db/client", () => ({ prisma: { listLink: { findMany } } }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: vi.fn() }));
vi.mock("@/lib/meta/client", () => ({ getMediaCaptionAndShortcode: vi.fn() }));

import {
  FALLBACK_OPENING,
  messageForList,
  perReelListsEnabled,
  resolveListForMedia,
} from "@/lib/lists/resolve";

const original = process.env.PER_REEL_LISTS;
afterEach(() => {
  if (original === undefined) delete process.env.PER_REEL_LISTS;
  else process.env.PER_REEL_LISTS = original;
  findMany.mockReset();
});

describe("per-reel lists switch", () => {
  it("is off by default", () => {
    delete process.env.PER_REEL_LISTS;
    expect(perReelListsEnabled()).toBe(false);
  });

  it("turns on only with PER_REEL_LISTS=on", () => {
    process.env.PER_REEL_LISTS = " ON ";
    expect(perReelListsEnabled()).toBe(true);
    process.env.PER_REEL_LISTS = "1";
    expect(perReelListsEnabled()).toBe(false);
  });

  it("resolves no list while off, without touching the database", async () => {
    delete process.env.PER_REEL_LISTS;
    const list = await resolveListForMedia({
      workspaceId: "w",
      accessToken: "t",
      mediaId: "m",
    });
    expect(list).toBeNull();
    expect(findMany).not.toHaveBeenCalled();
  });

  it("then falls back to the honest newsletter wording", () => {
    expect(
      messageForList("Hi {username}, you commented to get {list}.", null, FALLBACK_OPENING)
    ).toBe(FALLBACK_OPENING);
  });
});
