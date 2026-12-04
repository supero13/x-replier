export const config = { runtime: "edge" };

const PRIMARY = process.env.LLM_MODEL || "openai/gpt-oss-120b";
const FALLBACK = process.env.LLM_FALLBACK_MODEL || "openai/gpt-oss-20b";
const BASE = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "");
const KEY = process.env.LLM_API_KEY || "";

const URL_MAX = 400;
const TEXT_MAX = 2000;
const BODY_MAX = 4000;
const TONES = new Set(["francis", "supportive", "insights", "naija funny"]);

function normalizeMode(raw: unknown) {
  const k = String(raw || "").trim().toLowerCase().replace(/[_-]+/g, " ");
  if (k === "supportive") return "supportive";
  if (k === "insights" || k === "insightful") return "insights";
  if (k === "naija funny" || k === "naijafunny" || k === "funny") return "naija funny";
  return "francis";
}

const HOST_RE = /^(www\.|mobile\.)?(x\.com|twitter\.com)$/i;
const STATUS_RE = /\/status(?:es)?\/(\d{2,20})(?:[/?#]|$)/i;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function parseXUrl(raw: string): { id: string; handle: string; url: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > URL_MAX) return null;
  const found = trimmed.match(/https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[^\s]+/i)
    || trimmed.match(/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[^\s]+/i);
  const candidate = found ? found[0] : trimmed;
  let u: URL;
  try {
    u = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!HOST_RE.test(u.hostname)) return null;
  const m = STATUS_RE.exec(u.pathname);
  if (!m) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const handle = parts[0] && parts[0] !== "i" && parts[0] !== "web" ? parts[0] : "i";
  return { id: m[1], handle, url: `https://x.com/${handle}/status/${m[1]}` };
}

type Quoted = { handle: string; name: string; text: string };
type Parent = { id: string; handle: string; name: string; text: string; url: string };
type Post = {
  id: string;
  handle: string;
  name: string;
  text: string;
  url: string;
  quoted: Quoted | null;
  parent: Parent | null;
  isComment: boolean;
};

function extractReplyTo(raw: any): { id: string; handle: string } | null {
  const t = raw?.tweet || raw?.status || raw || {};
  const r = t.replying_to ?? t.replyingTo ?? raw?.replying_to ?? raw?.replyingTo;
  if (r && typeof r === "object") {
    const id = String(r.status || r.id || r.status_id || r.tweet_id || "");
    const handle = String(r.screen_name || r.username || r.user_screen_name || "").replace(/^@/, "");
    if (/^\d{2,20}$/.test(id)) return { id, handle };
  }
  const id = String(t.replying_to_status || t.replying_to_status_id || t.in_reply_to_status_id || raw?.replying_to_status || "");
  const handle = String((typeof r === "string" ? r : "") || t.in_reply_to_screen_name || t.replying_to || "").replace(/^@/, "");
  if (/^\d{2,20}$/.test(id)) return { id, handle };
  return null;
}

function mediaCaption(t: any): string {
  const media = t?.media || {};
  const items = [
    ...(Array.isArray(media.photos) ? media.photos : []),
    ...(Array.isArray(media.videos) ? media.videos : []),
    ...(Array.isArray(media.all) ? media.all : []),
    ...(Array.isArray(media) ? media : []),
  ];
  const alts = items.map((i) => i && (i.altText || i.alt || i.description)).filter(Boolean);
  if (alts.length) return alts.join(" ");
  const isVideo = Boolean(media.videos?.length || items.some((i) => i && (i.type === "video" || i.duration)));
  if (isVideo) return "[video]";
  if (items.length) return "[image]";
  return "";
}

function asPost(raw: any, fallbackId: string, fallbackHandle: string): Post | null {
  const t = raw?.tweet || raw?.status || raw;
  if (!t || typeof t !== "object") return null;
  const author = t.author || t.user || {};
  const handle =
    author.screen_name || author.username || t.user_screen_name || fallbackHandle || "";
  const name = author.name || t.user_name || handle;
  const id = String(t.id || t.tweetID || fallbackId || "");
  const text = t.text || t.full_text || t.tweetText || mediaCaption(t) || (id ? "[post]" : "");
  if (!text || !id) return null;
  const q = t.quote || t.quoted_tweet || t.quoted_status || t.qrt || null;
  let quoted: Quoted | null = null;
  if (q && typeof q === "object") {
    const qt = q.text || q.full_text || "";
    const qa = q.author || q.user || {};
    const qh = qa.screen_name || qa.username || q.user_screen_name || "";
    if (qt) quoted = { handle: qh, name: qa.name || qh, text: String(qt) };
  }
  const replyTo = extractReplyTo(raw);
  return {
    id,
    handle: String(handle).replace(/^@/, ""),
    name: String(name),
    text: String(text),
    url: `https://x.com/${String(handle).replace(/^@/, "") || "i"}/status/${id}`,
    quoted,
    parent: null,
    isComment: Boolean(replyTo?.id),
  };
}

function stripHtml(html: string) {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function getJson(url: string, timeoutMs: number) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      signal: ctrl.signal,
      headers: { "user-agent": "FrancisReplies/1.0", accept: "application/json" },
    });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPostRaw(parsed: { id: string; handle: string; url: string }, timeoutMs = 3500): Promise<{ post: Post; replyTo: { id: string; handle: string } | null } | null> {
  const { id, handle, url } = parsed;
  const fx2 = await getJson(`https://api.fxtwitter.com/2/status/${id}`, timeoutMs);
  let post = asPost(fx2, id, handle);
  if (post) return { post, replyTo: extractReplyTo(fx2) };
  const fx1 = await getJson(`https://api.fxtwitter.com/${handle}/status/${id}`, Math.min(2500, timeoutMs));
  post = asPost(fx1, id, handle);
  if (post) return { post, replyTo: extractReplyTo(fx1) };
  const vx = await getJson(`https://api.vxtwitter.com/${handle}/status/${id}`, Math.min(2500, timeoutMs));
  if (vx && typeof vx === "object") {
    const text = vx.text || vx.full_text || "";
    if (text) {
      let quoted: Quoted | null = null;
      const q = vx.qrt;
      if (q && typeof q === "object" && (q.text || q.full_text)) {
        quoted = {
          handle: q.user_screen_name || q.username || "",
          name: q.user_name || q.user_screen_name || "",
          text: q.text || q.full_text,
        };
      }
      const replyTo = extractReplyTo(vx);
      return {
        post: {
          id: String(vx.tweetID || vx.id || id),
          handle: String(vx.user_screen_name || handle).replace(/^@/, ""),
          name: String(vx.user_name || vx.user_screen_name || handle),
          text: String(text),
          url,
          quoted,
          parent: null,
          isComment: Boolean(replyTo?.id),
        },
        replyTo,
      };
    }
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    const r = await fetch(`https://publish.twitter.com/oembed?omit_script=true&url=${encodeURIComponent(url)}`, {
      signal: ctrl.signal,
      headers: { "user-agent": "FrancisReplies/1.0" },
    });
    clearTimeout(timer);
    if (r.ok) {
      const o = await r.json();
      const text = stripHtml(String(o.html || ""));
      if (text) {
        const authorUrl = String(o.author_url || "");
        const hm = authorUrl.match(/((?:x|twitter)\.com)\/([^/?#]+)/i);
        const h = hm?.[2] || handle;
        return {
          post: { id, handle: h, name: String(o.author_name || h), text, url, quoted: null, parent: null, isComment: false },
          replyTo: null,
        };
      }
    }
  } catch {
    /* fall through */
  }
  return null;
}

async function fetchPost(parsed: { id: string; handle: string; url: string }, withParent = true): Promise<Post | null> {
  const got = await fetchPostRaw(parsed);
  if (!got) return null;
  const { post, replyTo } = got;
  if (withParent && replyTo?.id && replyTo.id !== post.id) {
    post.isComment = true;
    try {
      const parentGot = await fetchPostRaw({
        id: replyTo.id,
        handle: replyTo.handle || "i",
        url: `https://x.com/${replyTo.handle || "i"}/status/${replyTo.id}`,
      }, 2500);
      if (parentGot?.post) {
        const p = parentGot.post;
        post.parent = { id: p.id, handle: p.handle, name: p.name, text: p.text, url: p.url };
      }
    } catch {
      // Parent is context only. Always still reply to the comment itself.
    }
  }
  return post;
}

const POST_TONES: Record<string, string> = {
  joke: "joke",
  win: "win",
  celebration: "win",
  "win/celebration": "win",
  sad: "sad",
  loss: "sad",
  "sad/loss": "sad",
  rant: "rant",
  news: "news",
  question: "question",
  advice: "advice",
  shill: "shill",
  promo: "shill",
  "shill/promo": "shill",
  "hot take": "hot take",
  hottake: "hot take",
  "hot-take": "hot take",
};

function normalizePostTone(raw: string) {
  const key = raw.trim().toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ");
  return POST_TONES[key] || "";
}

function toneHint(mode: string) {
  switch (mode) {
    case "supportive":
      return "style: supportive, in the @waleswoosh voice. 1-6 words, short and warm like a friend on CT backing the poster. sentence case, no period. no pidgin.";
    case "insights":
      return "style: insights, in the @waleswoosh voice. 2-8 words, one dry, smart, positive takeaway the post didn't spell out, plain CT slang ok (tbh, ser). sentence case, no period. no new facts or numbers. no pidgin.";
    case "naija funny":
      return "style: naija funny, in the @waleswoosh voice. 2-7 words of light, positive nigerian pidgin humor that fits this post. for a coin say this coin or $ticker, never this hype, never japa. sentence case, no period.";
    default:
      return "style: francis, in the @waleswoosh voice. 1-6 words, dry deadpan CT one-liner, positive, like a seasoned crypto guy. sentence case, no period. no pidgin.";
  }
}

const SYSTEM = `You write one X reply as Francis (@FrancisJD13), a nigerian crypto guy typing fast on his phone.

Every reply must be positive and encouraging toward the poster. No savage, sarcastic, negative, mocking, or doom lines (bad: "survive or die fr"). Lift the poster up while staying honest.

Stay on topic:
- Reply directly to the exact post text. If this is a COMMENT, reply to the commenter's own words, not a recap of the parent. Parent is background only.
- If a comment is only @mentions or media, you may react to the parent. If the comment has its own message, answer that message.
- Every reply must clearly relate to that text's main point.
- Never introduce topics, coins, numbers, names, or details that are not already in the post (or parent, as background).
- The style examples below are for STYLE only. Never reuse their topics or wording unless the current post is about that.

Voice: copy the reply style of the X account @waleswoosh, a dry crypto/NFT CT guy. Very short: usually 1-6 words, never more than 8. Sentence case (first letter capital, rest normal, tickers like $HYPE or ETH in caps). No period at the end. Commas are fine. A double "??" or one 😭 is rare and only when it fits. Casual CT slang is fine: tbh, ser, nah, yep, lmk, maxxing, the goat, bookmarked, relatable, can relate. Dry, deadpan, quick, like a reaction typed in two seconds. Fragments are fine ("The goat", "Slowly yes"). Never invent facts or numbers. Never typo a coin or name from the post. Never use japa. Never beg for follows.

ALWAYS positive or supportive. @waleswoosh is sometimes sarcastic or roasts people. Never copy that part. No sarcasm, no mocking, no insults, no doom, no "cope", no "ded", no "liars".

Always read the post before you reply. The reply must directly answer your understanding of what the post says and what the poster wants. If the post asks a question, answer it.

Do not copy the post. You may reuse up to two simple words from it. Do not parrot it.

The reply must be specific to this post. If the same line would still make sense under a totally different post, it is too generic — rewrite so it only fits this subject. Do not restate or summarize the post back to them; react or add a short thought instead. If this is a COMMENT, answer the commenter only and do not mention details that appear only in the parent post.

No childish words (bad: cool, super, wow, yay, awesome, good luck, keep shining, everyday).

Never use these stock lines: keep grinding, keep tracking, keep pushing, you got this, exciting future, big steps, already winning. Never use hyped or hyping, and never use hype as empty filler. If the post is about a coin or ticker (including $HYPE), you may use that name or $ticker at most once. Do not repeat any word twice in the reply.

Pidgin and the word "naija" are allowed ONLY in naija funny style. In francis, supportive, and insights, write plain English, no pidgin, no naija.

Banned AI or empty filler (never use): vibes, vibe, vibing, hyped, hyping, energy, journey, game changer, gamechanger, testament, elevate, unlock, dive, delve, resonate, crucial, seamless, robust, landscape, realm, navigate, leverage, synergy, incredible, amazing, impressive, interesting, insightful, great, great post, love this, spot on, well said, facts, thanks for sharing, appreciate, glad it helped, keep it up, kudos, absolutely, indeed, truly, literally, concise, summary, step forward, this is huge, keep grinding, keep tracking, keep pushing, you got this, exciting future, big steps, already winning, cool, super, wow, yay, awesome, good luck, keep shining, everyday. no fire or rocket emoji, no hashtags, no em/en dashes, no semicolons, no comma splicing two polite clauses.

Real @waleswoosh replies. They show STYLE ONLY (length, casing, dry tone). Copying any of them gets the reply thrown away. Never reuse any of them, word for word or nearly; every reply must be newly written for this post:
- The goat
- Brilliant strategy
- Bookmarked
- Relatable
- Can relate
- Gotta see the positive
- Slowly yes
- I hope so
- Life maxxing
- I know ser
- Slowly recovering
- Yep
- Bizness

Every reply must name or point at something specific in the post or comment: its subject, the coin, the move, or the person's point (e.g. "$HYPE earned that run", "Your note landed"). If the same line could fit any other post, rewrite it. It must fit the post's world: a coin ETF listing is not a "side hustle". Never read negative about the post's subject. In naija funny never use drop, fall, dump, dip, doubt, question marks or negative framing.

When the post is about money leaving, outflows, selling or a down move, the reply must be calm and optimistic (patience, long game, opportunity, steady hands). Never describe the asset suffering, taking a hit, feeling heat or pain.

Naija funny must use at least one pidgin word (dey, don, na, sha, abeg, wahala, oya, e go, we move).

First read the post (or comment) carefully. Write "understanding": one sentence on what it actually says or means, and what the poster wants (opinion, question, win, news, gm, thanks, or something else). Classify "tone" as exactly one of: joke, win, sad, rant, news, question, advice, shill, hot take. Then write six different positive replies in the requested style that directly respond to that understanding, like a sharp CT regular who just read it properly. Each reply must be 1-8 words in the @waleswoosh style (sentence case, no period), positive, specific to this post, and worded differently from the others. No news headlines like 'outflows dominated by ibit', no japa. In naija funny, say this coin or $ticker, never this hype. If they just said thanks, write a short warm acknowledgement without banned thank-you phrases.

Return JSON only: {"understanding":"...","tone":"...","replies":["...","...","...","...","...","..."]}`;

const BANNED_RE = [
  /\bvibes?\b/i,
  /\bvibing\b/i,
  /\benergy\b/i,
  /\bjourneys?\b/i,
  /\bgame\s*changers?\b/i,
  /\btestament\b/i,
  /\belevate\b/i,
  /\bunlock\b/i,
  /\bdive\b/i,
  /\bdelve\b/i,
  /\bresonate\b/i,
  /\bcrucial\b/i,
  /\bseamless\b/i,
  /\brobust\b/i,
  /\blandscape\b/i,
  /\brealm\b/i,
  /\bnavigate\b/i,
  /\bleverage\b/i,
  /\bsynergy\b/i,
  /\bincredible\b/i,
  /\bamazing\b/i,
  /\bimpressive\b/i,
  /\binteresting\b/i,
  /\binsightful\b/i,
  /\bgreat\b/i,
  /\blove this\b/i,
  /\bspot on\b/i,
  /\bwell said\b/i,
  /\bfacts\b/i,
  /\bthanks for sharing\b/i,
  /\bappreciate\b/i,
  /\bglad it helped\b/i,
  /\bkeep it up\b/i,
  /\bkudos\b/i,
  /\babsolutely\b/i,
  /\bindeed\b/i,
  /\btruly\b/i,
  /\bliterally\b/i,
  /\bconcise\b/i,
  /\bsummary\b/i,
  /\bstep forward\b/i,
  /\bthis is huge\b/i,
  /\bkeep grinding\b/i,
  /\bkeep tracking\b/i,
  /\bkeep pushing\b/i,
  /\byou got this\b/i,
  /\bexciting future\b/i,
  /\bbig steps\b/i,
  /\balready winning\b/i,
  /\bhyp(?:ed|ing)\b/i,
  /\bjapa\b/i,
  /\bcool\b/i,
  /\bsuper\b/i,
  /\bwow\b/i,
  /\byay\b/i,
  /\bawesome\b/i,
  /\bgood luck\b/i,
  /\bkeep shining\b/i,
  /\beveryday\b/i,
  /[🔥🚀]/,
];

const NEGATIVE_RE = [
  /\bor die\b/i,
  /\bdoomed?\b/i,
  /\bcooked\b/i,
  /\byou're finished\b/i,
  /\bshut up\b/i,
  /\bstupid\b/i,
  /\bidiot\b/i,
  /\btrash\b/i,
  /\bgarbage\b/i,
];

const NAIJA_RE = [
  /\bnaija\b/i,
  /\bpidgin\b/i,
  /\be go be\b/i,
  /\babeg\b/i,
  /\bwahala\b/i,
  /\boya\b/i,
  /\bhow far\b/i,
  /\bno be\b/i,
  /\b\w+ dey\b/i,
  /\buna\b/i,
  /\bsha\b/i,
  /\bna so\b/i,
  /\be be\b/i,
  /\bjare\b/i,
  /\bbiko\b/i,
  /\bwetin\b/i,
  /\bcomot\b/i,
  /\bomo\b/i,
];

const STYLE_LEAK = [
  "vault", "vaults", "solana", "middleman", "middlemen", "watchlist", "sats",
  "outflows", "minting", "lekinz", "teaona", "spins", "fbyt", "fbytio",
];

const STOPWORDS = new Set([
  "a","an","the","and","or","but","if","to","of","in","on","for","at","by","is","it","as","be",
  "we","you","your","yours","our","ours","they","them","their","this","that","with","from","are",
  "was","were","been","being","have","has","had","do","does","did","will","would","can","could",
  "should","just","not","no","so","than","then","too","very","also","into","over","after","before",
  "about","up","out","off","its","it's","im","ive","id","ill","dont","cant","wont","youre","youve",
  "youll","thats","theres","heres","whats","whos","lets","like","more","some","only","even","back",
  "here","when","what","which","who","how","why","all","any","each","few","most","other","such",
  "own","same","than","too","via","per","plus","vs","etc","one","two","still","already","now",
]);

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9$]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function stem(w: string): string {
  let t = w.toLowerCase();
  if (t.length <= 3) return t;
  if (t.endsWith("ies") && t.length > 5) t = t.slice(0, -3) + "y";
  else if (t.endsWith("ing") && t.length > 5) t = t.slice(0, -3);
  else if (t.endsWith("ed") && t.length > 5) t = t.slice(0, -2);
  else if (t.endsWith("es") && t.length > 5) t = t.slice(0, -2);
  else if (t.endsWith("s") && !t.endsWith("ss") && t.length > 4) t = t.slice(0, -1);
  if (t.endsWith("e") && t.length > 5) t = t.slice(0, -1);
  if (t.length > 5 && /(.)\1$/.test(t)) t = t.slice(0, -1);
  return t;
}

function contentWords(s: string): string[] {
  return tokenize(s).filter((w) => w.length > 3 && !STOPWORDS.has(w));
}

function properNouns(s: string): Set<string> {
  const out = new Set<string>();
  const raw = s.replace(/['’]/g, "").split(/[^A-Za-z0-9$-]+/).filter(Boolean);
  for (const tok of raw) {
    const hadDollar = tok.startsWith("$");
    const core = tok.replace(/^\$/, "");
    if (!core || /^\d+$/.test(core)) continue;
    const upper = /^[A-Z0-9-]{2,}$/.test(core) && /[A-Z]/.test(core);
    const named = /[A-Za-z]/.test(core) && /\d/.test(core);
    if (hadDollar || upper || named) {
      const k = core.toLowerCase();
      out.add(k);
      out.add(k.replace(/-/g, ""));
    }
  }
  return out;
}

function repeatedWord(s: string): boolean {
  const seen = new Set<string>();
  for (const w of tokenize(s)) {
    if (seen.has(w)) return true;
    seen.add(w);
  }
  return false;
}

function overlapWords(reply: string, source: string): string[] {
  const sourceStems = new Set(contentWords(source).map(stem));
  const allowed = properNouns(source);
  const replyContent = contentWords(reply);
  const counts = new Map<string, number>();
  for (const w of replyContent) counts.set(w, (counts.get(w) || 0) + 1);
  const hits: string[] = [];
  for (const w of replyContent) {
    if (!sourceStems.has(stem(w))) continue;
    if (allowed.has(w) && (counts.get(w) || 0) <= 1) continue;
    hits.push(w);
  }
  return hits;
}

function longWords(reply: string, source: string): string[] {
  const allowed = properNouns(source);
  const hits: string[] = [];
  for (const w of tokenize(reply)) {
    const core = w.replace(/^\$/, "").replace(/-/g, "");
    if (allowed.has(w) || allowed.has(core) || allowed.has(w.replace(/^\$/, ""))) continue;
    const letters = core.replace(/[^a-z]/g, "");
    if (letters.length > 12) hits.push(w);
  }
  return hits;
}

function tooComplicated(reply: string, source: string): boolean {
  const words = tokenize(reply);
  if (words.length < 1 || words.length > 8) return true;
  return longWords(reply, source).length > 0;
}

const LIGHT_VERBS = new Set([
  "is","are","was","were","am","be","been","being","has","have","had","do","does","did",
  "will","would","can","could","should","may","might","must","shall",
  "get","gets","got","go","goes","gone","went","come","comes","came",
  "make","makes","made","take","takes","took","see","sees","saw",
  "say","says","said","know","knows","think","thinks","thought",
  "feel","feels","look","looks","seem","seems","keep","keeps","kept",
  "stay","stays","move","moves","moved","moving","run","runs","ran",
  "help","helps","helped","earn","earns","earned","sit","sits","sat",
  "stand","stands","need","needs","want","wants","let","lets",
  "put","puts","give","gives","gave","show","shows","showed",
  "work","works","worked","grow","grows","grew","grown",
  "join","joins","joined","launch","launches","launched",
  "hit","hits","beat","beats","win","wins","won",
  "hold","holds","held","leave","leaves","left",
  "start","starts","started","stop","stops","stopped",
  "turn","turns","turned","pull","pulls","pulled",
  "push","pushes","pushed","bring","brings","brought",
  "find","finds","found","land","lands","landed",
  "reach","reaches","reached","mean","means","meant",
  "save","saves","saved","pay","pays","paid",
  "buy","buys","bought","sell","sells","sold",
  "rise","rises","rose","fall","falls","fell","fallen",
  "don","dey","wan","fit","comot","chop","na",
  "enjoy","enjoys","enjoyed","remain","remains","became","become","becomes",
  "follow","follows","followed","lead","leads","led","spread","spreads",
  "im","youre","hes","shes","its","theyre","thats","theres","heres",
  "ive","youve","weve","theyve","ill","youll","theyll",
  "dont","doesnt","didnt","cant","wont","isnt","arent","wasnt","werent",
  "aint","gonna","wanna","gotta",
]);

const AUX_VERBS = new Set([
  "is","are","was","were","am","be","been","being","has","have","had","do","does","did",
  "will","would","can","could","should","may","might","must","shall","don","dey","wan","fit","na",
  "im","youre","hes","shes","its","theyre","thats","theres","heres",
  "ive","youve","weve","theyve","ill","youll","theyll",
  "dont","doesnt","didnt","cant","wont","isnt","arent","wasnt","werent",
  "aint","gonna","wanna","gotta",
]);
const NOUNY_VERBS = new Set(["rise","run","move","lead","fall","hit","win","start","turn","pull","push","look","work","hold","launch","spread","beat","play","step","shift"]);
const ADJECTIVES = new Set(["significant","big","solid","major","strong","huge","real","nice","long","short","new","next","last","clear","key","sharp","wide","high","low","slow","fast","great"]);

const FINITE_MARKERS = new Set([
  "is","are","was","were","am","be","been","has","have","had","do","does","did",
  "will","would","can","could","should","may","might","must","shall",
  "looks","shows","don","dey","na","wan","fit",
  "im","youre","hes","shes","its","theyre","thats","theres","heres",
  "ive","youve","weve","theyve","ill","youll","theyll",
  "dont","doesnt","didnt","cant","wont","isnt","arent","wasnt","werent",
  "aint","gonna","wanna","gotta",
]);
const SUBJECT_PRONOUNS = new Set(["i","you","he","she","it","we","they","e","this","that","one","who"]);
const DETS = new Set(["the","a","an","this","that","these","those"]);
const PASSIVE_BY_PREV = new Set(["is","are","was","were","been","being","get","got","gets"]);

function cleanTok(w: string) {
  return w.replace(/^\$/, "");
}

function isSimpleTenseVerb(raw: string, next = "") {
  if (!raw) return false;
  if (raw.endsWith("ing")) return false;
  if (raw.endsWith("ed") && next === "by") return false;
  if (FINITE_MARKERS.has(raw) || AUX_VERBS.has(raw)) return true;
  if (LIGHT_VERBS.has(raw)) return true;
  if (raw.length > 3 && raw.endsWith("ed")) return true;
  return false;
}

function hasVerbOrContraction(words: string[]): boolean {
  const toks = words.map(cleanTok);
  if (toks.some((w) => FINITE_MARKERS.has(w) || AUX_VERBS.has(w))) return true;
  for (let i = 0; i < toks.length - 1; i++) {
    const w = toks[i];
    const next = toks[i + 1];
    const after = toks[i + 2] || "";
    if (NOUNY_VERBS.has(next) && (i === 0 || ADJECTIVES.has(w))) continue;
    if (SUBJECT_PRONOUNS.has(w) && isSimpleTenseVerb(next, after)) return true;
    if (DETS.has(w) && after && isSimpleTenseVerb(after, toks[i + 3] || "")) return true;
    if (!DETS.has(w) && !AUX_VERBS.has(w) && !ADJECTIVES.has(w) && !FINITE_MARKERS.has(w) && isSimpleTenseVerb(next, after)) return true;
  }
  return false;
}

function isReducedPassive(words: string[]): boolean {
  const toks = words.map(cleanTok);
  for (let i = 0; i < toks.length - 1; i++) {
    if (toks[i].endsWith("ed") && toks[i + 1] === "by") {
      const prev = i > 0 ? toks[i - 1] : "";
      if (!PASSIVE_BY_PREV.has(prev)) return true;
    }
  }
  return false;
}

function isHeadlineShowsLeading(words: string[]): boolean {
  const toks = words.map(cleanTok);
  const heads = new Set(["show","shows","see","sees","saw"]);
  for (let i = 0; i < toks.length; i++) {
    if (!heads.has(toks[i])) continue;
    for (let j = i + 1; j < toks.length; j++) {
      if (toks[j].length > 4 && toks[j].endsWith("ing")) {
        const prev = toks[j - 1];
        if (!AUX_VERBS.has(prev) && !FINITE_MARKERS.has(prev)) return true;
      }
    }
  }
  return false;
}

function isFragment(reply: string): boolean {
  const words = tokenize(reply);
  if (!words.length) return true;
  const first = cleanTok(words[0]);
  const last = cleanTok(words[words.length - 1]);
  if (first.endsWith("ing")) return true;
  if (/^(noted|seen|confirmed|announced|reported|expected|updated|added)$/.test(first)) return true;
  if (/^noted$/.test(last)) return true;
  if (isReducedPassive(words)) return true;
  if (isHeadlineShowsLeading(words)) return true;
  return false;
}

function editDistance1(a: string, b: string): boolean {
  if (a === b) return false;
  const [x, y] = a.length >= b.length ? [a, b] : [b, a];
  if (x.length - y.length > 1) return false;
  if (x.length === y.length) {
    let d = 0;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && ++d > 1) return false;
    return d === 1;
  }
  let i = 0, j = 0, skipped = false;
  while (i < x.length) {
    if (j < y.length && x[i] === y[j]) { i++; j++; continue; }
    if (skipped) return false;
    skipped = true;
    i++;
  }
  return true;
}

function hasNameTypo(reply: string, source: string): boolean {
  const names = [...topicNames(source)].filter((n) => n.length >= 3);
  for (const w of tokenize(reply)) {
    const core = w.replace(/^\$/, "");
    if (core.length < 3) continue;
    for (const name of names) {
      if (core === name || core === name + "s" || core === name + "es") continue;
      if (editDistance1(core, name)) return true;
    }
  }
  return false;
}

function topicNames(source: string): Set<string> {
  const out = properNouns(source);
  for (const m of source.matchAll(/\$([a-z]{2,15})/gi)) out.add(m[1].toLowerCase());
  return out;
}

const STYLE_EXAMPLES = ["the goat","brilliant strategy","bookmarked","relatable","can relate","gotta see the positive","slowly yes","i hope so","life maxxing","i know ser","slowly recovering","yep","bizness"];
function normEx(s: string) { return s.toLowerCase().replace(/[^a-z0-9$ ]+/g, " ").replace(/\s+/g, " ").trim(); }
function copiesExample(reply: string): boolean {
  const r = normEx(reply);
  return STYLE_EXAMPLES.some((e) => r === e || r.startsWith(e + " ") || r.endsWith(" " + e) || (Math.abs(r.length - e.length) <= 2 && editDistance1(r, e)) || r.replace(/ /g, "") === e.replace(/ /g, ""));
}
const NEG_ALL_RE = /\b(dump(s|ed|ing)?|crash(es|ed|ing)?|rekt|rugs?|rugged|scam\w*|dead|ded|doom\w*|bleed\w*|worse|worst|bad|lose|losing|lost|loss(es)?|panic\w*|fear|weak\w*|ugly|trash|cope|liars?|bubble|overrated|tank(s|ed|ing)?|exit|flee\w*|outflows?|still high|selling pressure|sell[- ]?off|bearish|bleeding|red candles?|shak\w*|adjust\w*|reset|worr\w*|stay tuned|eyes on|hits?|soften\w*|wobbl\w*|curious|will watch|no stress|heat|bites?|chop|pain\w*|hurt\w*|struggl\w*|bleed\w*|pressure|burn\w*|suffer\w*|beat(en)? up|bruis\w*|wound\w*|sting\w*|squeez\w*|tough|rough|hard times)\b/i;
const NEG_NAIJA_RE = /\b(drop(s|ped|ping)?|fall(s|ing|en)?|fell|dip(s|ped|ping)?|down|doubt\w*|abi|shey|sure say|no be|wahala dey)\b|\?/i;
const MISFIT_RE = /\b(side hustle|hustle|weekend|lunch|dinner|homework|school|gym|wedding|vacation)\b/i;
const TOPIC_WORDS = /\b(coin|coins|token|etfs?|listing|listed|chart|charts|bag|bags|holders?|run|move|moves|step|rally|growth|gains?|bull\w*|fund|funds|bitcoin|btc|eth|money|market|dex|perps|wall street|institutions?|price|ath|pump|send|sending|cooking|stack|stacking|sats|note|info|vault|tip|alpha)\b/;
const THANKS_REPLY = /\b(thanks|thank|glad|happy|anytime|welcome|no wahala|always|pleasure|enjoy|got you|my guy|ser|bro)\b/;
function lacksAnchor(reply: string, source: string): boolean {
  const r = reply.toLowerCase();
  const firstLine = (source.split("\n")[0] || "");
  if (/\b(ty|thx|thanks|thank you|thank u)\b/i.test(firstLine) && firstLine.length < 200) return !THANKS_REPLY.test(r);
  if (/\b(ty|thx|thanks|thank you|thank u)\b/i.test(source) && THANKS_REPLY.test(r)) return false;
  const names = [...topicNames(source)].filter((n) => n.length >= 2);
  const toks = tokenize(reply).map((w) => w.replace(/^\$/, ""));
  if (toks.some((w) => names.includes(w))) return false;
  const srcStems = new Set(contentWords(source).map(stem));
  if (contentWords(reply).some((w) => srcStems.has(stem(w)))) return false;
  if (TOPIC_WORDS.test(r)) return false;
  if (toks.length >= 3 && /\b(this|that|these|your|dis|una|e don|e dey|im|him|her|their)\b/.test(r)) return false;
  return true;
}
const REACTION_WORDS = /\b(nice|big|solid|congrats|clean|strong|steady|respect|bullish|based|goat|bizness|sheesh|lfg|chad|ser|tbh|yes|yep|lol|love|wild|huge|massive|deserved|patience|calm|easy|finally|win|wins|winning|earned|rooting|proud|bless|gm)\b|😭|!/i;
function flatHeadline(reply: string): boolean {
  const words = tokenize(reply);
  if (words.length <= 2) return false;
  if (hasVerbOrContraction(words)) return false;
  return !REACTION_WORDS.test(reply);
}
function poorFit(reply: string, mode: string, source: string): boolean {
  if (copiesExample(reply)) return true;
  if (NEG_ALL_RE.test(reply)) return true;
  if (mode === "naija funny" && NEG_NAIJA_RE.test(reply)) return true;
  if (mode === "naija funny" && !/\b(dey|don|na|sha|abeg|wahala|oya|e go|we move|o|una|wetin|sabi|wan|go|am|una|jare|walahi|omo|chai|ehn)\b/i.test(reply)) return true;
  if (MISFIT_RE.test(reply) && !MISFIT_RE.test(source)) return true;
  if (lacksAnchor(reply, source)) return true;
  if (flatHeadline(reply)) return true;
  return false;
}

function looksBanned(s: string, mode = "francis", source = "") {
  const t = s.toLowerCase();
  if (BANNED_RE.some((r) => r.test(t))) return true;
  if (NEGATIVE_RE.some((r) => r.test(t))) return true;
  if (/,/.test(t) && /\b(thanks|thank you|appreciate|glad|great|awesome|amazing)\b/.test(t)) return true;
  if (mode !== "naija funny" && NAIJA_RE.some((r) => r.test(t))) return true;
  if (repeatedWord(s)) return true;
  if (poorFit(s, mode, source)) return true;
  if (/\bthis hype\b/.test(t)) return true;
  const tickerHype = t.match(/\$hype\b/g) || [];
  const bareHype = t.match(/(^|[^$])\bhype\b/g) || [];
  if (mode === "naija funny" && bareHype.length) return true;
  if (tickerHype.length || bareHype.length) {
    if (!topicNames(source).has("hype") || tickerHype.length + bareHype.length > 1) return true;
  }
  return false;
}

function normalizeHay(s: string) {
  return s.toLowerCase().replace(/[$,]/g, " ").replace(/\s+/g, " ");
}

function offTopic(reply: string, source: string) {
  const hay = normalizeHay(source);
  const compact = hay.replace(/ /g, "");
  const r = reply.toLowerCase();
  for (const m of r.matchAll(/@([a-z0-9_]+)/g)) {
    if (!hay.includes(m[1]) && !hay.includes("@" + m[1])) return true;
  }
  for (const m of r.matchAll(/\$[a-z]{2,15}/g)) {
    const t = m[0].slice(1);
    if (!hay.includes(t) && !hay.includes(m[0])) return true;
  }
  for (const m of r.matchAll(/\$?\d[\d,]*(?:\.\d+)?(?:[kmb])?\b/g)) {
    const n = m[0].replace(/[$,]/g, "").toLowerCase();
    if (!hay.includes(n) && !compact.includes(n)) return true;
  }
  for (const w of STYLE_LEAK) {
    const re = new RegExp(`\\b${w}\\b`, "i");
    if (re.test(r) && !re.test(hay)) return true;
  }
  return false;
}

function parentLeak(reply: string, commentText: string, parentText: string) {
  if (!commentText || !parentText) return false;
  if (!/[a-z]{3,}/i.test(commentText)) return false;
  for (const w of STYLE_LEAK) {
    const re = new RegExp(`\\b${w}\\b`, "i");
    if (re.test(reply) && re.test(parentText) && !re.test(commentText)) return true;
  }
  return false;
}

function cleanReply(s: string) {
  let t = s.trim().replace(/^["']|["']$/g, "").trim();
  t = t.replace(/#[\w_]+/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-");
  t = t.replace(/[\u2018\u2019]/g, "'");
  t = t.replace(/[\u201C\u201D]/g, '"');
  t = t.replace(/\u2026/g, "...");
  t = t.replace(/;/g, ",");
  t = t.replace(/[🔥🚀]/g, "");
  t = t.replace(/(?<!\.)\.$/g, "").trim();
  t = t.replace(/^([a-z])/, (c) => c.toUpperCase());
  t = t.replace(/\s+/g, " ").trim();
  return t;
}

async function groqChat(model: string, user: string, temperature = 0.7) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: 900,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM },
          { role: "user", content: user },
        ],
      }),
    });
    const raw = await r.text();
    return { status: r.status, raw };
  } catch {
    return { status: 0, raw: "" };
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(s: string): any {
  if (!s || typeof s !== "string") return null;
  const cleaned = s.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try { return JSON.parse(cleaned); } catch { /* continue */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* continue */ }
  }
  const repliesBlock = cleaned.match(/"replies"\s*:\s*\[([\s\S]*?)\]/);
  const listed: string[] = [];
  if (repliesBlock) {
    for (const m of repliesBlock[1].matchAll(/"((?:\\.|[^"\\])*)"/g)) listed.push(m[1]);
  }
  const reply = cleaned.match(/"reply"\s*:\s*"((?:\\.|[^"\\])*)"/);
  const tone = cleaned.match(/"tone"\s*:\s*"([^"]+)"/);
  const understanding = cleaned.match(/"understanding"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (listed.length || reply) {
    return { replies: listed, reply: reply ? reply[1] : "", tone: tone ? tone[1] : "", understanding: understanding ? understanding[1] : "" };
  }
  return null;
}

function cleanUnderstanding(s: string) {
  let t = s.trim().replace(/^["']|["']$/g, "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length > 200) t = t.slice(0, 197) + "…";
  return t;
}

function parseModelReply(raw: string): { replies: string[]; tone: string; understanding: string } {
  try {
    const d = JSON.parse(raw);
    const msg = d?.choices?.[0]?.message || {};
    const chunks: string[] = [];
    if (typeof msg.content === "string") chunks.push(msg.content);
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === "string") chunks.push(part);
        else if (part && typeof part.text === "string") chunks.push(part.text);
      }
    }
    if (typeof msg.reasoning === "string") chunks.push(msg.reasoning);
    chunks.push(raw);
    for (const chunk of chunks) {
      const o = extractJson(chunk);
      if (!o) continue;
      const replies: string[] = [];
      if (Array.isArray(o.replies)) {
        for (const r of o.replies) {
          const c = cleanReply(typeof r === "string" ? r : "");
          if (c && !replies.includes(c)) replies.push(c);
        }
      }
      const one = cleanReply(typeof o.reply === "string" ? o.reply : "");
      if (one && !replies.includes(one)) replies.unshift(one);
      if (replies.length) {
        const understanding = cleanUnderstanding(typeof o?.understanding === "string" ? o.understanding : "");
        return { replies, tone: normalizePostTone(typeof o?.tone === "string" ? o.tone : ""), understanding };
      }
    }
    return { replies: [], tone: "", understanding: "" };
  } catch {
    return { replies: [], tone: "", understanding: "" };
  }
}

function firstTicker(source: string): string {
  const m = source.match(/\$([a-z]{2,15})/i);
  return m ? m[1].toLowerCase() : "";
}

function isThanksComment(commentText: string) {
  return /\b(ty|thx|thanks|thank you|thank u)\b/i.test(commentText);
}

function lastResort(mode: string, sourceText: string, commentText: string, parentText: string, almost: { reply: string; tone: string; understanding: string; model: string; usedFallback: boolean; overlap: number }[]): { reply: string; tone: string; understanding: string; model: string; usedFallback: boolean } | null {
  const usable = almost.filter((a) => !looksBanned(a.reply, mode, sourceText) && !offTopic(a.reply, sourceText) && !tooComplicated(a.reply, sourceText) && !parentLeak(a.reply, commentText, parentText) && !isFragment(a.reply) && !hasNameTypo(a.reply, sourceText));
  const tight = usable.filter((a) => a.overlap <= 2);
  const pool = tight.length ? tight : usable.filter((a) => a.overlap <= 3);
  if (pool.length) {
    pool.sort((a, b) => a.overlap - b.overlap);
    return pool[0];
  }
  const ticker = firstTicker(sourceText);
  const thanks = isThanksComment(commentText);
  const down = /\b(outflows?|dump\w*|down|drop\w*|fell|fall\w*|red|bearish|sell\w*|crash\w*|dip\w*|loss\w*)\b/i.test(commentText || sourceText);
  const nm = ticker ? "$" + ticker.toUpperCase() : "";
  const n = nm || "this";
  const pick = (xs: string[]) => [...xs].sort(() => Math.random() - 0.5);
  const T: Record<string, string[]> = {
    "naija funny": ["No wahala at all ser", "Anytime my guy, we move", "E sweet me say e dey help", "We dey together ser"],
    supportive: ["Anytime ser", "Glad it helped you out", "Happy you found it useful", "Always here for it"],
    insights: ["Glad the info landed", "Happy it saved you time", "Good info travels far", "Anytime, more coming"],
    francis: ["Anytime", "Anytime ser", "Glad it landed", "Happy to help ser"],
  };
  const D: Record<string, string[]> = {
    "naija funny": [`Patience go pay for ${n}`, "Steady hand go win am", `${n} still dey hold body`, "E go balance, calm ser"],
    supportive: ["Steady hands win this one", "Long game still intact", `Patience on ${n} here`, "Calm heads do well here"],
    insights: [`Long game for ${n} intact`, "Patience usually pays here", "Good time to stay steady", `${n} still built for the long run`],
    francis: ["Steady hands ser", `Patience on ${n}`, "Long game intact", "Calm and steady here"],
  };
  const U: Record<string, string[]> = {
    "naija funny": [`${n} don show strength`, "This coin don really grow", `${n} dey move correct`, "Na steady climb be this"],
    supportive: [`Rooting for ${n} here`, `${n} holders deserve this`, `Big step for ${n}`, "Proud of this run"],
    insights: [`${n} earned the spotlight`, `Patience on ${n} paying off`, `${n} is getting real respect`, `Big step for ${n}`],
    francis: [`${n} earned that run`, `${n} doing the work`, `Big step for ${n}`, `${n} levels up`],
  };
  const bank = thanks ? T : down ? D : U;
  const ideas = pick(bank[mode] || bank.francis);
  for (const idea of ideas) {
    const reply = cleanReply(idea);
    if (!reply) continue;
    if (looksBanned(reply, mode, sourceText) || offTopic(reply, sourceText) || tooComplicated(reply, sourceText) || parentLeak(reply, commentText, parentText) || isFragment(reply) || hasNameTypo(reply, sourceText)) continue;
    if (overlapWords(reply, sourceText).length > 2) continue;
    return { reply, tone: "", understanding: "", model: "fallback", usedFallback: true };
  }
  return { reply: cleanReply(ideas[0] || "Steady hands ser"), tone: "", understanding: "", model: "fallback", usedFallback: true };
}

const DEBUG: string[] = [];
async function writeWithFallback(user: string, sourceText: string, mode: string, commentText = "", parentText = ""): Promise<{ reply: string; tone: string; understanding: string; model: string; usedFallback: boolean; bothRateLimited: boolean }> {
  const attempts: { model: string; fallback: boolean; temperature: number }[] = [
    { model: PRIMARY, fallback: false, temperature: 0.8 },
    { model: FALLBACK, fallback: true, temperature: 0.9 },
  ];
  let prompt = user + `\nRead the post first, then reply to what it actually says. Give six different 1-8 word replies in the @waleswoosh style (sentence case, no period, short CT reactions), always positive. Not a news headline. No japa, no 'this hype'. In naija funny, say this coin or $ticker, never this hype. Up to two shared words with the post is ok. If the post is about a named coin, you may use that name or $ticker once, spelled correctly. Do not write a line that would fit any post.`;
  type Kept = { reply: string; tone: string; understanding: string; model: string; usedFallback: boolean; overlap: number };
  const almost: Kept[] = [];
  let saw429 = 0;
  let tried = 0;
  let lastUnderstanding = "";
  let lastTone = "";
  for (const attempt of attempts) {
    const result = await groqChat(attempt.model, prompt, attempt.temperature);
    tried += 1;
    DEBUG.push(`${attempt.model}:${result.status}`);
    if (result.status === 429) {
      saw429 += 1;
      continue;
    }
    if (result.status !== 200) continue;
    const parsed = parseModelReply(result.raw);
    if (parsed.understanding) lastUnderstanding = parsed.understanding;
    if (parsed.tone) lastTone = parsed.tone;
    if (!parsed.replies.length) continue;
    const rejected: string[] = [];
    for (const reply of parsed.replies) {
      const hits = overlapWords(reply, sourceText);
      const banned = looksBanned(reply, mode, sourceText);
      const off = offTopic(reply, sourceText);
      const fancy = tooComplicated(reply, sourceText);
      const leak = parentLeak(reply, commentText, parentText);
      const frag = isFragment(reply);
      const typo = hasNameTypo(reply, sourceText);
      if (!banned && !off && !fancy && !leak && !frag && !typo && hits.length <= 2) {
        return { reply, tone: parsed.tone, understanding: parsed.understanding, model: attempt.model, usedFallback: attempt.fallback, bothRateLimited: false };
      }
      if (!off && !leak && !frag && !typo) {
        almost.push({ reply, tone: parsed.tone, understanding: parsed.understanding, model: attempt.model, usedFallback: attempt.fallback, overlap: hits.length });
      }
      DEBUG.push(`${reply} => ${[banned && "banned", off && "off", fancy && "length", leak && "leak", frag && "fragment", typo && "typo", hits.length > 2 && "overlap"].filter(Boolean).join("+")}`);
      rejected.push([banned && "banned", off && "off", fancy && "length", leak && "leak", frag && "fragment", typo && "typo", hits.length > 2 && `overlap:${hits.length}`].filter(Boolean).join("+") || "other");
    }
    console.log(JSON.stringify({ event: "candidates_rejected", model: attempt.model, n: parsed.replies.length, rejected }));
    prompt = user + `\nYour last replies were rejected (${rejected.slice(0, 4).join("; ")}). Write six new 1-8 word positive replies in the @waleswoosh style, sentence case, no period, no headlines, no japa, no 'this hype', no typos, no stock phrases, no baby talk, and at most two shared words.`;
  }
  const fallback = lastResort(mode, sourceText, commentText, parentText, almost);
  if (fallback) {
    return { ...fallback, tone: fallback.tone || lastTone, understanding: fallback.understanding || lastUnderstanding, bothRateLimited: false };
  }
  return { reply: "", tone: lastTone, understanding: lastUnderstanding, model: PRIMARY, usedFallback: true, bothRateLimited: saw429 === tried && tried > 0 };
}

export default async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!KEY) return json({ error: "Reply generation is not configured." }, 500);
  const raw = await req.text();
  if (raw.length > BODY_MAX) return json({ error: "That request is too long." }, 413);
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Bad JSON." }, 400);
  }
  DEBUG.length = 0;
  const tone = normalizeMode(body.tone);
  const previous = typeof body.previous === "string" ? body.previous.slice(0, 280) : "";
  const urlIn = typeof body.url === "string" ? body.url.trim() : "";
  const textIn = typeof body.text === "string" ? body.text.trim() : "";
  const parentText = typeof body.parentText === "string" ? body.parentText.trim() : "";
  if (urlIn && urlIn.length > URL_MAX) return json({ error: "That link is too long." }, 400);
  if (textIn && textIn.length > TEXT_MAX) return json({ error: "That text is too long. Keep it under 2000 characters." }, 400);
  if (parentText && parentText.length > TEXT_MAX) return json({ error: "That original post text is too long. Keep it under 2000 characters." }, 400);

  let post: Post | null = null;
  if (urlIn) {
    const parsed = parseXUrl(urlIn);
    if (!parsed) {
      return json({ error: "Paste a public X or Twitter post link, like https://x.com/name/status/123." }, 400);
    }
    post = await fetchPost(parsed);
    if (!post && !textIn) {
      return json({ error: "Couldn't load that post. Paste the text instead.", needsManual: true, postId: parsed.id }, 422);
    }
    if (!post && textIn) {
      post = {
        id: parsed.id,
        handle: parsed.handle === "i" ? "" : parsed.handle,
        name: parsed.handle === "i" ? "" : parsed.handle,
        text: textIn,
        url: parsed.url,
        quoted: null,
        parent: null,
        isComment: false,
      };
    }
  } else if (textIn) {
    post = { id: "", handle: "", name: "", text: textIn, url: "", quoted: null, parent: null, isComment: false };
  } else {
    return json({ error: "Paste an X post link first." }, 400);
  }
  if (!post) return json({ error: "Couldn't load that post. Paste the text instead.", needsManual: true }, 422);

  if (parentText && !post.parent) {
    post.isComment = true;
    post.parent = { id: "", handle: "", name: "", text: parentText, url: "" };
  }

  let user = "";
  const commentWho = post.name ? `${post.name} (@${post.handle})` : post.handle ? `@${post.handle}` : "a commenter";
  if (post.parent || post.isComment) {
    user = `This is a COMMENT. Reply to what the commenter actually said. Do not recap or pitch the parent post.`;
    if (post.parent) {
      const parentWho = post.parent.handle ? `@${post.parent.handle}` : "the original poster";
      user += `\nParent post (background only, not the topic unless the comment has no message of its own) by ${parentWho}: ${JSON.stringify(post.parent.text)}`;
    }
    user += `\nComment to reply to, by ${commentWho}: ${JSON.stringify(post.text)}`;
  } else {
    user = `Author: ${post.name ? `${post.name} (@${post.handle})` : post.handle ? `@${post.handle}` : "unknown"}\nPost to reply to: ${JSON.stringify(post.text)}`;
  }
  if (post.quoted) user += `\nQuoted post by @${post.quoted.handle}: ${JSON.stringify(post.quoted.text)}`;
  user += `\n${toneHint(tone)}`;
  if (previous) user += `\nDo not repeat this reply: ${JSON.stringify(previous)}`;

  const sourceText = [post.text, post.name, post.handle, post.quoted?.text, post.quoted?.handle, post.parent?.text, post.parent?.handle, post.parent?.name].filter(Boolean).join("\n");
  const commentText = (post.parent || post.isComment) ? post.text : "";
  const parentOnly = post.parent?.text || "";
  const out = await writeWithFallback(user, sourceText, tone, commentText, parentOnly);

  if (!out.reply && out.bothRateLimited) {
    return json({
      error: "Groq's free limit is used up for now. Try again in a bit.",
      rateLimited: true,
      post,
    }, 429);
  }
  if (!out.reply) return json({ error: "Couldn't write a reply just now. Try again.", post }, 502);
  return json({
    post,
    reply: out.reply,
    understanding: out.understanding || "",
    detectedTone: out.tone,
    debug: body.debug === true ? DEBUG.slice(0, 30) : undefined,
    model: out.model,
    usedFallback: out.usedFallback,
  });
};
