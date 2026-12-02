import { describe, expect, it } from "vitest";
import { intentGetsList, parseIntent, quickIntent } from "@/lib/comments/intent";

describe("quickIntent", () => {
  it("treats emoji, mentions and number-one requests as requests", () => {
    expect(quickIntent("🔥🔥")).toBe("request");
    expect(quickIntent("@friend")).toBe("request");
    expect(quickIntent("N1")).toBe("request");
    expect(quickIntent("No. 1 please send it to me now")).toBe("request");
    expect(quickIntent("number one?")).toBe("request");
    expect(quickIntent("Name?")).toBe("request");
  });

  it("leaves longer comments to the model", () => {
    expect(quickIntent("I think Blundstone is not right to be in the list")).toBeNull();
    expect(quickIntent("Great advices BTW, thanks a lot")).toBeNull();
  });
});

describe("parseIntent", () => {
  it("reads the model's word and defaults to request", () => {
    expect(parseIntent("Opinion.")).toBe("opinion");
    expect(parseIntent("praise")).toBe("praise");
    expect(parseIntent("maybe")).toBe("request");
    expect(parseIntent("")).toBe("request");
  });
});

describe("intentGetsList", () => {
  it("sends the list to requests and guesses only", () => {
    expect(intentGetsList("request")).toBe(true);
    expect(intentGetsList("guess")).toBe(true);
    expect(intentGetsList("opinion")).toBe(false);
    expect(intentGetsList("question")).toBe(false);
    expect(intentGetsList("praise")).toBe(false);
  });
});
