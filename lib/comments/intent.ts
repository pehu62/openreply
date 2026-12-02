import { callClaude, classifierEnabled } from "@/lib/lists/classify";

/**
 * What a comment is asking for, so the campaign only answers the people who
 * want the list.
 *
 * A reel that says "comment to get the #1" draws mostly requests ("n1",
 * "name?", an emoji), and those get the DM. It also draws people who argue
 * with a pick, defend a brand, ask about sizing or just say thanks. Sending
 * them "you commented to get the list" is what makes the account read as a
 * bot; those comments are kept aside, without a DM or a public reply, for a
 * personal answer.
 *
 * Short and emoji comments are settled here without a model call. Anything
 * longer is read by Claude. Whenever the answer is unclear or the call fails,
 * the comment counts as a request: a missed DM costs more than an extra one.
 */

export type CommentIntent =
  | "request"
  | "guess"
  | "opinion"
  | "question"
  | "praise"
  | "other";

const INTENTS: CommentIntent[] = [
  "request",
  "guess",
  "opinion",
  "question",
  "praise",
  "other",
];

/** Intents that get the list. */
export function intentGetsList(intent: CommentIntent): boolean {
  return intent === "request" || intent === "guess";
}

const NUMBER_ONE = /^(?:#|n|no|nr|num|number|numero|número|nummer|n°|nº)?\s*\.?\s*(?:1|one|uno|eins)\b/i;

/**
 * The answer for comments that need no model: emoji-only comments, "n1"
 * style requests and very short comments without a question. Returns null
 * when the comment has to be read.
 */
export function quickIntent(text: string): CommentIntent | null {
  const body = text.replace(/@[\w.]+/g, " ").trim();
  if (!/[\p{L}\p{N}]/u.test(body)) return "request";
  if (NUMBER_ONE.test(body)) return "request";
  const words = body.split(/\s+/).filter(Boolean);
  if (words.length <= 3) return "request";
  return null;
}

/** Parse the model's one-word answer; anything unexpected is a request. */
export function parseIntent(answer: string): CommentIntent {
  const word = answer.trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-z]/g, "");
  return INTENTS.includes(word as CommentIntent) ? (word as CommentIntent) : "request";
}

export async function classifyCommentIntent(text: string): Promise<CommentIntent> {
  const quick = quickIntent(text);
  if (quick) return quick;
  if (!classifierEnabled()) return "request";

  const prompt = [
    "A menswear creator posts Instagram reels that end with 'comment to get the list' or 'comment to get the #1'. Viewers comment, in any language, and an automation sends the list by DM.",
    "Classify this comment with one word:",
    "request: wants the list, the names, the link, or the #1 (\"what is number 1?\", \"send me the names please\", \"which one?\", \"where can I buy them?\").",
    "guess: proposes what the #1 or a brand is (\"I think it's Smythson\").",
    "opinion: disagrees, debates, defends or criticises a brand or the video.",
    "question: asks something unrelated to getting the list (sizing, prices, advice, the creator's life).",
    "praise: thanks or compliments without asking for anything.",
    "other: spam or unrelated.",
    "If the comment could be a request, answer request.",
    "",
    `Comment: ${text.slice(0, 600)}`,
    "",
    "Answer with the word only.",
  ].join("\n");

  try {
    return parseIntent(await callClaude([{ type: "text", text: prompt }], 5));
  } catch (error) {
    console.log(
      "[Intent] Classification failed, treating as a request:",
      error instanceof Error ? error.message : String(error)
    );
    return "request";
  }
}
