import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ prisma: {} }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: vi.fn() }));
vi.mock("@/lib/meta/client", () => ({ getMediaCaptionAndShortcode: vi.fn() }));

import {
  captionHashtags,
  normalizeListKey,
  pickList,
  renderListName,
} from "@/lib/lists/resolve";

describe("normalizeListKey", () => {
  it("keeps hashtags lowercase and bare", () => {
    expect(normalizeListKey(" #UGG ")).toBe("#ugg");
    expect(normalizeListKey("#Loro-Piana")).toBe("#loropiana");
    expect(normalizeListKey("#")).toBeNull();
  });

  it("reads the shortcode out of a reel link", () => {
    expect(
      normalizeListKey("https://www.instagram.com/reel/DgarhtAuDlj/?igsh=abc")
    ).toBe("DgarhtAuDlj");
    expect(
      normalizeListKey("https://www.instagram.com/connoisseurbyhugo/reel/DgarhtAuDlj/")
    ).toBe("DgarhtAuDlj");
    expect(normalizeListKey("DgarhtAuDlj")).toBe("DgarhtAuDlj");
  });

  it("refuses anything else", () => {
    expect(normalizeListKey("ugg boots")).toBeNull();
    expect(normalizeListKey("")).toBeNull();
  });
});

describe("pickList", () => {
  const lists = [
    { key: "#ugg", name: "UGG", url: "https://a" },
    { key: "#cos", name: "COS", url: "https://b" },
    { key: "DgarhtAuDlj", name: "Reel", url: "https://c" },
  ];

  it("prefers the entry registered for the reel", () => {
    expect(pickList(lists, "DgarhtAuDlj", "Comment #ugg")?.name).toBe("Reel");
  });

  it("uses the first known hashtag of the caption", () => {
    expect(pickList(lists, "other", "Comment to get the #1 #COS #ugg")?.name).toBe(
      "COS"
    );
  });

  it("returns null without a known key", () => {
    expect(pickList(lists, null, "Comment to get the #1")).toBeNull();
  });

  it("reads hashtags in order", () => {
    expect(captionHashtags("a #One b #two_2")).toEqual(["#one", "#two_2"]);
  });
});

describe("renderListName", () => {
  it("fills {list} with the name or a neutral default", () => {
    expect(renderListName("Get {list}.", { name: "UGG" })).toBe("Get UGG.");
    expect(renderListName("Get {LIST}.", null)).toBe("Get the full list.");
  });
});
