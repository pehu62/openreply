import type { ListEntry } from "./resolve";

/**
 * Recognise the list a reel promises from its cover, so nobody has to tag
 * reels by hand. The covers carry the subject in large type ("Don't buy
 * Barbour", "Stop buying Hermès ties"), which a vision model reads reliably;
 * anything it is not sure about comes back as null and gets the fallback.
 *
 * Needs ANTHROPIC_API_KEY on the worker; without it this is a no-op.
 */

const API_URL = "https://api.anthropic.com/v1/messages";
const MAX_IMAGE_BYTES = 4_500_000;

export function classifierEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function model(): string {
  return process.env.LIST_CLASSIFIER_MODEL || "claude-haiku-4-5";
}

export async function callClaude(content: unknown[], maxTokens = 40): Promise<string> {
  const response = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY as string,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: model(),
      max_tokens: maxTokens,
      messages: [{ role: "user", content }],
    }),
  });
  if (!response.ok) {
    throw new Error(`Anthropic API ${response.status}: ${await response.text()}`);
  }
  const data = (await response.json()) as {
    content?: Array<{ type: string; text?: string }>;
  };
  return (data.content ?? [])
    .map((block) => (block.type === "text" ? block.text ?? "" : ""))
    .join("")
    .trim();
}

async function imageBlock(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Cover download ${response.status}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error("Cover too large");
  const type = (response.headers.get("content-type") ?? "image/jpeg")
    .split(";")[0]
    .trim();
  const mediaType = ["image/jpeg", "image/png", "image/webp", "image/gif"].includes(
    type
  )
    ? type
    : "image/jpeg";
  return {
    type: "image",
    source: { type: "base64", media_type: mediaType, data: buffer.toString("base64") },
  };
}

/** Parse the model's answer into one of the known keys, or null. */
export function parseClassifierAnswer(
  answer: string,
  lists: ListEntry[]
): ListEntry | null {
  const token = answer.trim().split(/\s+/)[0]?.replace(/[.,;:"'`]+$/g, "") ?? "";
  if (!token || token.toUpperCase() === "NONE") return null;
  return lists.find((list) => list.key.toLowerCase() === token.toLowerCase()) ?? null;
}

/**
 * The list this reel promises, read from its cover and caption, or null.
 * Only keys of lists that are not themselves reel shortcodes are offered.
 */
export async function classifyReel({
  thumbnailUrl,
  caption,
  lists,
}: {
  thumbnailUrl: string | null;
  caption: string;
  lists: ListEntry[];
}): Promise<ListEntry | null> {
  if (!classifierEnabled() || !thumbnailUrl) return null;
  const candidates = lists.filter((list) => list.key.startsWith("#"));
  if (candidates.length === 0) return null;

  const prompt = [
    "This is the cover of an Instagram reel by a luxury and menswear creator.",
    "Viewers comment to receive the list the video is about (usually five alternatives to a famous brand or product).",
    `Caption: ${caption.slice(0, 500) || "(none)"}`,
    "",
    "Which of these lists does the reel promise? Answer with the key only (for example #barbour), or NONE if no list clearly matches the subject on the cover. Do not guess.",
    "",
    ...candidates.map((list) => `${list.key} | ${list.name}`),
  ].join("\n");

  const answer = await callClaude([
    await imageBlock(thumbnailUrl),
    { type: "text", text: prompt },
  ]);
  return parseClassifierAnswer(answer, candidates);
}

/**
 * Turn a Substack post title into the phrase that follows "you commented to
 * get": "Don't buy UGG. Five sheepskin boots to buy instead" becomes "the five
 * sheepskin boots to buy instead of UGG". Falls back to the title.
 */
export async function listNameFromTitle(title: string): Promise<string> {
  if (!classifierEnabled()) return title;
  try {
    const answer = await callClaude(
      [
        {
          type: "text",
          text: [
            "Rewrite this newsletter title as a short noun phrase that completes the sentence \"you commented to get ...\".",
            "Start with \"the\", keep brand names, no quotes, no final punctuation, no em dashes.",
            "Example: \"Don't buy UGG. Five sheepskin boots to buy instead\" -> the five sheepskin boots to buy instead of UGG",
            `Title: ${title}`,
            "Answer with the phrase only.",
          ].join("\n"),
        },
      ],
      60
    );
    const phrase = answer.split("\n")[0].replace(/^["']|["'.]$/g, "").trim();
    return phrase.length > 3 && phrase.length < 160 ? phrase : title;
  } catch {
    return title;
  }
}
