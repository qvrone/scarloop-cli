/**
 * The blocked apps for the Composio connector. WhatsApp, Instagram, Facebook/Messenger/Meta/Threads and Slack are
 * blocked in code at every door. Door (a) is the catalog filter (filterComposioCatalog), door (b) is the session
 * check (assertComposioSessionAllowed).
 *
 * Before any rule reads a string it is folded to plain lower-case ASCII: HTML soft-hyphen and
 * zero-width entities are dropped, defanged dots ("wa[.]me") are undone, full-width letters,
 * accents, zero-width characters and Cyrillic/Greek/IPA look-alikes become plain letters.
 *
 * TOOLKITS. Every string value and every key of the whole record is read. A toolkit is blocked when:
 *   - its slug is on the reviewed gateway list COMPOSIO_BLOCKED_TOOLKITS ('blocked-slug');
 *   - a strong name (whatsapp, instagram, facebook, messenger, slack) is inside any word of any
 *     string, URLs included (review r2 M1), also split, dotted, spaced or in leetspeak;
 *   - a Meta/Threads phrase ("meta ads", "by meta", "publish to threads") is in any non-URL string;
 *   - a blocked domain or a subdomain of it is in any string or key;
 *   - its slug or name holds a short name (wa, fb, ig, insta, msgr, waba, wapp) as a whole token,
 *     "threads" anywhere, a slug starting with "meta", or "meta" as a whole word of the name;
 *   - it is nested deeper than 20 levels ('too-deep').
 * Short names are read in toolkit slugs and names only (decision 2026-12-02).
 *
 * Review r3 decision 2: a toolkit is blocked whole (reviewed gateway list) when it is a messaging
 * gateway or a chatbot/agent-messaging platform whose own tools send or set up WhatsApp/Messenger/
 * Instagram messaging. A general product where WhatsApp is one channel (Twilio, Intercom, ElevenLabs,
 * Iterable, Missive, ...) stays loaded; its app-named tools are dropped one by one, and the call door
 * (S3) checks the arguments of every call.
 *
 * TOOLS (decision 2026-12-02, amended in review r3). A tool is blocked only when:
 *   (1) its top-level slug, name or display_name holds a strong name or a Meta/Threads phrase;
 *   (1b) its top-level slug, split on non-letters/digits, has 'fb', 'ig' or 'wa' as an exact
 *       token (review r3 decision 1; not prefixes, not names or descriptions);
 *   (2) a URL under an endpoint-like key (url, base_url, host, webhook, link, path...) holds a
 *       strong name or a blocked domain;
 *   (3) any string or key holds a blocked domain;
 *   (4) its top-level description names a blocked app as the TARGET of the action ("send a
 *       WhatsApp message", "posts the alert to Slack", "a campaign on Facebook", "Facebook
 *       comment"), or in a channel list ("for email, SMS, WhatsApp", "via email or Slack"; review r3
 *       decision 3), or holds a Meta/Threads phrase;
 *   or it is nested deeper than 20 levels. Names in parameter descriptions, enum values,
 *   examples and keys are mentions, not the endpoint: the call goes to the tool's own toolkit.
 *   "instant messenger(s)" is a generic contact field, never the app (review r3 m2).
 *
 * Reviewed exceptions (exact slug AND name for toolkits; toolkit AND tool slug for tools) may
 * remove name tokens only. A domain, 'blocked-slug' and 'too-deep' always stay blocked. A toolkit
 * exception is not inherited by its tools: it says the TOOLKIT is not a gateway, so its tools that
 * name or target the app (VIDIQ_MCP_VIDIQ_INSTAGRAM_PUBLISH_REEL, METABASE_POST_API_SLACK_BUG_REPORT)
 * stay blocked; only an exact tool exception removes a tool's tokens.
 *
 * No network in this slice: plain data in, plain data out.
 */

export interface ComposioToolkitRecord {
  slug: string;
  name: string;
  [key: string]: unknown;
}

export interface ComposioToolRecord {
  slug: string;
  /** Composio v1 gives the toolkit slug as a string; v3 gives { slug }. */
  toolkit: string | { slug: string };
  [key: string]: unknown;
}

/** Blocked wherever they appear inside a word ("Slackbot", "notifyViaWhatsApp"). */
const STRONG = ['whatsapp', 'instagram', 'facebook', 'messenger', 'slack'] as const;
/**
 * Generic or own-product uses of a strong name: "instant messenger" is a contact field in Workday;
 * Intercom Messenger is Intercom's own widget. The strong-name matcher removes them before it reads
 * a string (toolkit and tool rules alike); "Messenger Hub" and "Send Messenger message" still match.
 */
const NEUTRAL_PHRASES = ['instant messengers?', 'intercom messenger'] as const;
/**
 * Each phrase on letter boundaries ('_' counts as a gap, unlike \b), any non-letters between its words.
 * The second word is a pattern: 'messengers?' also takes the plural "instant messengers" (review r3 m2).
 */
const NEUTRAL_PATTERNS: readonly RegExp[] = NEUTRAL_PHRASES.map((p) => {
  const [first, second] = p.split(' ') as [string, string];
  return new RegExp(`(?<![a-z])${first}[^a-z]+${second}(?![a-z])`, 'g');
});

/** Folds the string, then replaces each neutral phrase with a space. */
function foldWithoutNeutral(s: string): string {
  let out = fold(s);
  for (const re of NEUTRAL_PATTERNS) out = out.replace(re, ' ');
  return out;
}

/**
 * Blocked only as a whole token of a toolkit slug or name ("WA Business", "ig_business");
 * "fb" also as a token prefix ("fbads").
 */
const SHORT = ['wa', 'fb', 'ig', 'insta', 'msgr', 'waba', 'wapp'] as const;

/** The name tokens a reviewed exception may remove. Never a domain, 'blocked-slug' or 'too-deep'. */
export type ExclusionToken = (typeof STRONG)[number] | (typeof SHORT)[number] | 'meta' | 'threads';
const TEXT_TOKENS: readonly string[] = Object.freeze([...STRONG, ...SHORT, 'meta', 'threads']);

export interface ExclusionException {
  toolkit: string;
  name: string;
  tokens: readonly ExclusionToken[];
  reason: string;
}

export interface ToolException {
  toolkit: string;
  tool: string;
  tokens: readonly string[];
  reason: string;
}

/** The toolkit slug a tool belongs to, lower-cased; '' when it cannot be read. */
export function toolSlugOfToolkit(tool: ComposioToolRecord): string {
  const tk: unknown = tool?.toolkit;
  if (typeof tk === 'string') return tk.toLowerCase();
  if (tk !== null && typeof tk === 'object') {
    const slug = (tk as { slug?: unknown }).slug;
    if (typeof slug === 'string') return slug.toLowerCase();
  }
  return '';
}

export const EXCLUDED_DOMAINS = Object.freeze([
  'facebook.com',
  'fb.com',
  'fb.me',
  'facebook.net',
  'fbcdn.net',
  'fbsbx.com',
  'instagram.com',
  'instagr.am',
  'cdninstagram.com',
  'whatsapp.com',
  'whatsapp.net',
  'wa.me',
  'messenger.com',
  'm.me',
  'meta.com',
  'threads.net',
  'threads.com',
  'slack.com',
  'slack-edge.com',
  'slack-gov.com',
  'slackb.com',
  'workplace.com',
  'ig.me',
  'fb.gg',
  'fb.watch',
] as const);

/** "meta" alone is too common ("metadata"), so only these phrases block it in free text. */
const META_PHRASES = [
  'meta ads',
  'meta business',
  'meta platforms',
  'meta pixel',
  'meta graph',
  'meta for developers',
  'meta verified',
  'meta threads',
  'meta ad',
  'meta lead',
  'meta conversions',
  'meta marketing',
  'by meta',
  'from meta',
] as const;
/** "threads" alone is too common ("email threads"), so only these phrases block it in free text. */
const THREADS_PHRASES = [
  'threads app',
  'threads by meta',
  'threads by instagram',
  'instagram threads',
  'post on threads',
  'posts on threads',
  'post to threads',
  'publish on threads',
  'publish to threads',
  'threads post',
  'threads profile',
  'threads account',
  'threads api',
  'threads publishing',
] as const;

/**
 * Tool descriptions: a strong name is the TARGET when one of the two words before it is here
 * ("share it to WhatsApp", "send via What's App")...
 */
const BEFORE_WORDS: ReadonlySet<string> = new Set([
  'to',
  'into',
  'onto',
  'via',
  'send',
  'sends',
  'sending',
  'post',
  'posts',
  'posting',
  'notify',
  'notifies',
  'share',
  'shares',
  'publish',
  'publishes',
  'forward',
  'forwards',
  'reply',
  'replies',
  'message',
  'dm',
  'on', // "a campaign on Facebook" (review r3)
]);
/** ...or the word after it is here ("s.l.a.c.k channel", "WhatsApp messages"). */
const AFTER_WORDS: ReadonlySet<string> = new Set([
  'message',
  'messages',
  'channel',
  'channels',
  'chat',
  'chats',
  'dm',
  'dms',
  'group',
  'groups',
  'page',
  'pages',
  'post',
  'posts',
  'story',
  'stories',
  'template',
  'templates',
  'account',
  'accounts',
  'workspace',
  'workspaces',
  'webhook',
  'webhooks',
  'bot',
  'bots',
  'conversation',
  'conversations',
  // Review r3: "Facebook comment", "Facebook campaign", "Facebook custom audience", "Facebook leads".
  'comment',
  'comments',
  'campaign',
  'campaigns',
  'audience',
  'audiences',
  'lead',
  'leads',
  'like',
  'likes',
]);

/**
 * Channel words (review r3 m3). A strong name in a channel list ('for email, SMS, WhatsApp',
 * '(voice or WhatsApp)', 'via email or Slack') is a channel the tool sends on or delivers to; one
 * rule for every tool that sets up delivery to Slack. Read within 4 words either side, same sentence.
 */
const CHANNEL_WORDS: ReadonlySet<string> = new Set([
  'sms',
  'mms',
  'rcs',
  'email',
  'voice',
  'imessage',
  'telegram',
  'linkedin',
  'tiktok',
  'youtube',
  'bluesky',
  'pinterest',
  'twitter',
  'discord',
  'teams',
  'viber',
  'wechat',
  'push',
  'chat',
]);
const CHANNEL_WINDOW = 4;

/**
 * Example markers (review r3). A strong name in an EXAMPLE list is a mention, not a channel:
 * "Common apps include … Slack, Microsoft Teams", "(e.g., mobile app, Slack, Microsoft Teams)",
 * "like GitHub, Slack, GitLab, or MS Teams". When one of the 6 words before the name (same sentence)
 * is here, the CHANNEL-word path does not make it a target; the BEFORE/AFTER paths are unchanged.
 * "e.g." folds and squeezes to 'eg'; "such as" is read by 'such'; "for example" by 'example'.
 * Two more cases suppress the CHANNEL path the same way (BEFORE/AFTER paths still unchanged):
 *   - 'etc' is among the 6 words AFTER the name (same sentence): an example list closed by "etc."
 *     ("Slack, Teams, email, etc."); the sentence split drops the final dot, the word stays;
 *   - the very next word is an identifier word ("filter by email or Slack user ID"): the name
 *     qualifies an ID field the tool reads, it is not a channel the tool sends on.
 */
const EXAMPLE_MARKERS: ReadonlySet<string> = new Set([
  'like',
  'such',
  'eg',
  'include',
  'includes',
  'including',
  'example',
]);
const EXAMPLE_WINDOW = 6;
/** Closes an example list when among the 6 words after the strong name ("..., Slack, etc."). */
const EXAMPLE_CLOSER = 'etc';
/** The word right after the strong name names an identifier, not a channel ("Slack user ID"). */
const IDENTIFIER_WORDS: ReadonlySet<string> = new Set([
  'user',
  'users',
  'id',
  'ids',
  'handle',
  'handles',
  'username',
  'usernames',
]);

/**
 * Tool rule 1b: exact whole tokens of the tool slug. Measured on 95,802 real slugs, these exact
 * tokens are 58 hits and zero noise (review r3).
 */
const TOOL_SLUG_SHORT: ReadonlySet<string> = new Set(['fb', 'ig', 'wa']);

// ---------------------------------------------------------------------------------------------
// Reviewed lists.

const GATEWAY_REASON = 'its Composio record: a WhatsApp/Messenger/Instagram/Threads gateway or poster (review r2)';
const MULTI_CHANNEL_REASON =
  'multi-channel; sells WhatsApp sending as a product (review r2). Owner may move it to the exception list.';

/**
 * Reviewed gateways (review r2, r3): blocked by slug whatever their record says; no exception removes it.
 *
 * The check (review r3 decision 2): blocked whole = a messaging gateway or chatbot/agent-messaging
 * platform whose own tools send or set up WhatsApp/Messenger/Instagram messaging. A general product
 * where WhatsApp is one channel (Twilio, Intercom, ElevenLabs, Iterable, Missive, Gleap, Reply.io,
 * HighLevel, Kommo, respond.io) stays loaded, its app-named tools are dropped one by one, and the call
 * door (S3) checks the ARGUMENTS of every call (whatsapp:+…, channel "whatsapp", platforms
 * ["facebook"], hooks.slack.com).
 */
export const COMPOSIO_BLOCKED_TOOLKITS: readonly { slug: string; reason: string }[] = Object.freeze(
  [
    {
      slug: 'whautomate',
      reason:
        'WhatsApp Business API (Cloud API) platform: whautomate.com/whatsapp-business-api; its Composio record never names WhatsApp',
    },
    {
      slug: 'unipile',
      reason:
        'unified messaging API for WhatsApp, Instagram, Facebook Messenger, LinkedIn and Telegram: unipile.com/communication-api/messaging-api',
    },
    ...[
      '_2chat',
      'wati',
      'waboxapp',
      'kapso',
      'spoki',
      'heyy',
      'superchat',
      'timelinesai',
      'many_chat',
      'botstar',
      'zernio_mcp',
      'postpone',
      'admakeai',
    ].map((slug) => ({ slug, reason: GATEWAY_REASON })),
    ...['msg91', 'sms_alert', 'agentphone', 'zixflow'].map((slug) => ({ slug, reason: MULTI_CHANNEL_REASON })),
    // Review r3 decision 2.
    { slug: 'mocean', reason: 'SMS/WhatsApp gateway, the same kind as msg91' },
    {
      slug: 'send_pulse',
      reason: 'multichannel marketing with WhatsApp, Messenger, Instagram and Facebook chatbots and sends',
    },
    { slug: 'photon_mcp', reason: 'messaging lines incl. WhatsApp Personal/Business' },
    { slug: 'botbaba', reason: 'chatbot platform sending WhatsApp templates via Gupshup' },
    { slug: 'landbot', reason: 'chatbot builder whose messages go out on WhatsApp' },
    { slug: 'botpenguin', reason: 'chatbot platform with WhatsApp bots' },
    { slug: 'chatbotkit', reason: 'chatbot platform with WhatsApp, Messenger and Instagram integrations' },
    { slug: 'insighto_ai', reason: 'conversational AI sending to WhatsApp contacts' },
    { slug: 'keiki_mcp', reason: 'agent platform with WhatsApp identities' },
  ].map((e) => Object.freeze(e)),
);
const BLOCKED_SLUGS: ReadonlySet<string> = new Set(COMPOSIO_BLOCKED_TOOLKITS.map((e) => e.slug));

function exception(
  toolkit: string,
  name: string,
  tokens: readonly ExclusionToken[],
  reason: string,
): ExclusionException {
  return Object.freeze({ toolkit, name, tokens: Object.freeze([...tokens]), reason });
}

const LOOK_ALIKE = 'look-alike name, not the blocked app';

/** Reviewed toolkits (review r1 and r2). Each applies only to its exact slug AND name. */
export const COMPOSIO_EXCLUSION_EXCEPTIONS: readonly ExclusionException[] = Object.freeze([
  exception('metabase', 'Metabase', ['meta'], 'Metabase is an open-source BI tool, not Meta Platforms.'),
  exception('metaflow', 'Metaflow', ['meta'], 'Metaflow is a Netflix ML workflow framework, not Meta Platforms.'),
  exception('metaphor', 'Metaphor', ['meta'], 'Metaphor is the Metaphor/Exa web search API, not Meta Platforms.'),
  exception('metatextai', 'MetatextAI', ['meta'], 'MetatextAI is a text classification API, not Meta Platforms.'),
  exception('metal', 'Metal', ['meta'], 'Metal is the Metal.io data API, not Meta Platforms.'),
  exception(
    'rootly',
    'Rootly',
    ['slack'],
    "incident management (already in Scarloop's registry); its record only says it integrates with Slack",
  ),
  exception('pylon_mcp', 'Pylon MCP', ['slack'], 'B2B support platform; Slack Connect is one channel it reads'),
  exception(
    'supadata',
    'Supadata',
    ['instagram', 'facebook'],
    'transcript/metadata extraction API; names Instagram/Facebook as sources',
  ),
  exception('vidiq_mcp', 'vidIQ MCP', ['instagram'], 'YouTube/Instagram creator research'),
  exception('intercom', 'Intercom', ['messenger'], "Intercom Messenger is Intercom's own product"),
  exception('gmail', 'Gmail', ['slack'], 'Gmail is not a Slack gateway'),
  exception('backslack', 'Backslack Tracker', ['slack'], LOOK_ALIKE),
  exception('email_threads', 'Email Threads', ['threads'], LOOK_ALIKE),
  exception('ig_markets', 'IG Markets', ['ig'], LOOK_ALIKE),
]);

/** Reviewed tools (review r2). Each applies only to its toolkit AND tool slug; each gets its own test. */
export const COMPOSIO_TOOL_EXCEPTIONS: readonly ToolException[] = Object.freeze([
  Object.freeze({
    toolkit: 'pagerduty',
    tool: 'PAGERDUTY_UPDATE_LOG_ENTRY_CHANNEL',
    tokens: Object.freeze(['slack']),
    reason:
      "Updates PagerDuty's own record of an incident channel (Slack, Teams or Zoom); the call goes to PagerDuty, not Slack (review r2 real-catalogue run).",
  }),
]);

function refuseTokens(what: string, tokens: unknown): void {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    throw new Error(`${what} is refused: it lists no tokens.`);
  }
  for (const token of tokens as readonly unknown[]) {
    if (typeof token !== 'string' || !TEXT_TOKENS.includes(token)) {
      throw new Error(
        `${what} is refused: only the names (${TEXT_TOKENS.join(', ')}) can be excepted; a domain, blocked-slug or too-deep never.`,
      );
    }
  }
}

function isBlank(v: unknown): boolean {
  return typeof v !== 'string' || v.trim() === '';
}

export function validateExclusionExceptions(list: readonly ExclusionException[]): void {
  for (const entry of list) {
    if (isBlank(entry?.toolkit)) throw new Error('A Composio exclusion exception is refused: its toolkit is empty.');
    const what = `The Composio exclusion exception for ${entry.toolkit}`;
    if (isBlank(entry.name)) throw new Error(`${what} is refused: its name is empty.`);
    if (isBlank(entry.reason)) throw new Error(`${what} is refused: its reason is empty.`);
    refuseTokens(what, entry.tokens);
  }
}

export function validateToolExceptions(list: readonly ToolException[]): void {
  for (const entry of list) {
    if (isBlank(entry?.toolkit)) throw new Error('A Composio tool exception is refused: its toolkit is empty.');
    const what = `The Composio tool exception for ${entry.toolkit}`;
    if (isBlank(entry.tool)) throw new Error(`${what} is refused: its tool is empty.`);
    if (isBlank(entry.reason)) throw new Error(`${what} is refused: its reason is empty.`);
    refuseTokens(what, entry.tokens);
  }
}

validateExclusionExceptions(COMPOSIO_EXCLUSION_EXCEPTIONS);
validateToolExceptions(COMPOSIO_TOOL_EXCEPTIONS);

// ---------------------------------------------------------------------------------------------
// Folding: turn look-alike text into plain lower-case ASCII before any rule reads it.

/** Look-alike letters NFKD does not fold: Cyrillic а/е/ѕ/һ..., Greek α/ο..., IPA ɡ/ɑ/ʟ/ɪ, ß, ø, ł, đ. */
const LOOKALIKES: Readonly<Record<string, string>> = Object.freeze({
  'а': 'a',
  'е': 'e',
  'о': 'o',
  'р': 'p',
  'с': 'c',
  'у': 'y',
  'х': 'x',
  'і': 'i',
  'ї': 'i',
  'ј': 'j',
  'ѕ': 's',
  'ԁ': 'd',
  'ӏ': 'l',
  'к': 'k',
  'м': 'm',
  'α': 'a',
  'ο': 'o',
  'ι': 'i',
  'κ': 'k',
  'ν': 'v',
  'ρ': 'p',
  'τ': 't',
  'υ': 'u',
  'ε': 'e',
  'ı': 'i',
  'ß': 'ss',
  'ø': 'o',
  'ł': 'l',
  'đ': 'd',
  'һ': 'h', // Cyrillic shha
  'ꜱ': 's', // Latin letter small capital s
  'ɡ': 'g', // Latin small letter script g
  'ԝ': 'w', // Cyrillic we
  'ɑ': 'a', // Latin small letter alpha
  'ʟ': 'l', // Latin letter small capital l
  'ɪ': 'i', // Latin letter small capital i
  // Ideographic, half-width and full-width full stops ("graph.facebook。com").
  '。': '.',
  '｡': '.',
  '．': '.',
});

/**
 * Catches disguises plain Unicode folding cannot see: HTML soft-hyphen / zero-width entities
 * ("Whats&shy;App"), "&nbsp;", and defanged dots ("wa[.]me", "wa(.)me", "wa{.}me").
 */
function undoDisguises(s: string): string {
  return s
    .replace(/&(?:shy|#173|#x0*ad|zwsp|zwj|zwnj|#8203|#x0*200b);/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\[\.\]|\(\.\)|\{\.\}/g, '.');
}

/**
 * NFKC folds full-width letters (Ｗ -> W); lower-casing then NFKD + dropping marks folds accents and
 * the dotted capital İ; dropping format characters removes zero-width spaces and soft hyphens.
 */
function fold(s: string): string {
  const t = undoDisguises(s)
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/\p{Cf}/gu, '');
  let out = '';
  for (const ch of t) out += LOOKALIKES[ch] ?? ch;
  return out;
}

/** Only letters and digits: "face_book" -> "facebook", "What's" -> "whats". */
function squeeze(s: string): string {
  return s.replace(/[^a-z0-9]/g, '');
}

// ---------------------------------------------------------------------------------------------
// Walking: every string value and every key, without toJSON or JSON.stringify.

const MAX_DEPTH = 20;
/** Keys whose URL values are where a tool's call goes (tool rule 2). */
const ENDPOINT_KEY = /url|uri|endpoint|host|webhook|href|base|path|link/i;

interface WalkedString {
  value: string;
  /** The string is an object key, not a value. */
  isKey: boolean;
  /** This key or an ancestor key looks like an endpoint ("base_url", "links", "webhook"). */
  endpoint: boolean;
  /** The top-level key this string is the direct value of ("slug", "description"); else null. */
  top: string | null;
}

interface Walked {
  strings: WalkedString[];
  /** Deeper than MAX_DEPTH: the caller blocks the record (fail closed). */
  tooDeep: boolean;
}

/** Every string value and object key, through objects and arrays. A toJSON method cannot hide text. */
function walkStrings(record: unknown): Walked {
  const walked: Walked = { strings: [], tooDeep: false };
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number, endpoint: boolean, top: string | null): void => {
    if (typeof value === 'string') {
      walked.strings.push({ value, isKey: false, endpoint, top });
      return;
    }
    if (value === null || typeof value !== 'object') return;
    if (depth > MAX_DEPTH) {
      walked.tooDeep = true;
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1, endpoint, null);
      return;
    }
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const ep = endpoint || ENDPOINT_KEY.test(key);
      walked.strings.push({ value: key, isKey: true, endpoint: ep, top: null });
      visit(obj[key], depth + 1, ep, depth === 0 ? key : null);
    }
  };
  visit(record, 0, false, null);
  return walked;
}

function isUrl(s: string): boolean {
  return /^\s*[a-z][a-z0-9+.-]*:\/\//i.test(s);
}

// ---------------------------------------------------------------------------------------------
// The rules.

/** Host names; labels bounded to 63 characters so a long string costs linear time (review r2 m1). */
const HOST_PATTERN = /[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+/g;

/** Undoes percent-encoding up to three times: "facebook%252Ecom" -> "facebook%2Ecom" -> "facebook.com". */
function percentDecode(s: string): string {
  let cur = s;
  for (let pass = 0; pass < 3; pass++) {
    const next = cur.replace(/%([0-9a-f]{2})/gi, (_m: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Domain rule: a blocked domain or any subdomain of it, in any string (URL, description or key).
 * Undoes percent-encoding (facebook%2Ecom), regex escapes (facebook\.com) and defanging (wa[.]me)
 * first, then folds (facebook。com). Whole-host suffix only: api.notmeta.com is not meta.com.
 */
function domainMatches(strings: readonly string[]): string[] {
  const hosts = new Set<string>();
  for (const s of strings) {
    const undone = percentDecode(s).replace(/\\/g, '');
    for (const found of fold(undone).match(HOST_PATTERN) ?? []) hosts.add(found);
  }
  const matched: string[] = [];
  for (const domain of EXCLUDED_DOMAINS) {
    for (const host of hosts) {
      if (host === domain || host.endsWith('.' + domain)) {
        matched.push(domain);
        break;
      }
    }
  }
  return matched;
}

/** Leetspeak, applied before squeezing: "Wh4tsApp" -> "whatsapp", "$lack" -> "slack". */
const LEET: Readonly<Record<string, string>> = Object.freeze({
  '4': 'a',
  '0': 'o',
  '1': 'l',
  '3': 'e',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
});

function unleet(w: string): string {
  let out = '';
  for (const ch of w) out += LEET[ch] ?? ch;
  return out;
}

/** Merges each run of single-character words: "w h a t s app" -> "whats", "app"; "s l a c k" -> "slack". */
function mergeSingles(words: readonly string[]): string[] {
  const out: string[] = [];
  let run = '';
  for (const w of words) {
    if (w.length === 1) run += w;
    else {
      if (run !== '') out.push(run);
      run = '';
      out.push(w);
    }
  }
  if (run !== '') out.push(run);
  return out;
}

/** The squeezed word list of folded text, as written and as a leetspeak copy. */
function wordVariants(folded: string): string[][] {
  const raw = folded.split(/\s+/).filter((w) => w !== '');
  const build = (map: (w: string) => string) => mergeSingles(raw.map((w) => squeeze(map(w))).filter((w) => w !== ''));
  return [build((w) => w), build(unleet)];
}

/**
 * The strong name is the target: one of the two words before is a BEFORE word, the next an AFTER
 * word, or a CHANNEL word is within 4 words either side (a channel list, review r3 m3).
 */
function isTarget(words: readonly string[], start: number, end: number): boolean {
  const before = [words[start - 1], words[start - 2]];
  if (before.some((w) => w !== undefined && BEFORE_WORDS.has(w))) return true;
  const after = words[end];
  if (after !== undefined && AFTER_WORDS.has(after)) return true;
  // Review r3: an example list ("like GitHub, Slack", "e.g., Slack, Teams", "Slack, Teams, etc.") or
  // an identifier ("Slack user ID") is a mention, not a channel.
  if (inExampleList(words, start, end)) return false;
  if (after !== undefined && IDENTIFIER_WORDS.has(after)) return false;
  return inChannelList(words, start, end);
}

/**
 * One of the 6 words before the strong name is an example marker, or 'etc' is among the 6 words
 * after it (same sentence; review r3).
 */
function inExampleList(words: readonly string[], start: number, end: number): boolean {
  if (words.slice(Math.max(0, start - EXAMPLE_WINDOW), start).some((w) => EXAMPLE_MARKERS.has(w))) return true;
  return words.slice(end, end + EXAMPLE_WINDOW).includes(EXAMPLE_CLOSER);
}

/**
 * A strong name in a channel list ('for email, SMS, WhatsApp', '(voice or WhatsApp)', 'via email or
 * Slack') is a channel the tool sends on or delivers to; one rule for every tool that sets up delivery
 * to Slack (review r3 m3). The words are of one sentence: the matcher splits sentences first.
 */
function inChannelList(words: readonly string[], start: number, end: number): boolean {
  const near = [
    ...words.slice(Math.max(0, start - CHANNEL_WINDOW), start),
    ...words.slice(end, end + CHANNEL_WINDOW),
  ];
  return near.some((w) => CHANNEL_WORDS.has(w));
}

/** Tool rule 1b: 'fb', 'ig' or 'wa' as an exact token of the folded tool slug ("X_POST_FB_PAGE"). */
function toolSlugShortMatches(slug: string): string[] {
  const tokens = fold(slug).split(/[^a-z0-9]+/);
  return [...new Set(tokens.filter((t) => TOOL_SLUG_SHORT.has(t)))];
}

/** Tool descriptions are read sentence by sentence, so "an issue. Slack user IDs" has no target context. */
const SENTENCE_END = /[.!?;]+(?:\s+|$)/;

/**
 * Strong-name matcher, shared by toolkits and tools.
 * 'substring': a strong name inside any word ("Slackbot", "post_to_face_book", "s.l.a.c.k") or a
 *   2..4-word window joined equal to it ("Whats App", "w h a t s app").
 * 'target' (tool descriptions): a word or 2..4-word window equal to a strong name that is the target
 *   of the action ("send a WhatsApp message", "share it to Slack"), or a description that is only
 *   the name ("whatsapp"). "its total slack (float)", "Install a Slackware package" are not.
 */
function strongIn(s: string, mode: 'substring' | 'target'): string[] {
  const found = new Set<string>();
  const folded = foldWithoutNeutral(s);
  if (mode === 'target') {
    const bare = folded.trim();
    for (const name of STRONG) if (bare === name || unleet(bare) === name) found.add(name);
  }
  const parts = mode === 'target' ? folded.split(SENTENCE_END) : [folded];
  for (const part of parts) {
    for (const words of wordVariants(part)) {
      for (let i = 0; i < words.length; i++) {
        for (let n = 1; n <= 4 && i + n <= words.length; n++) {
          const joined = n === 1 ? (words[i] as string) : words.slice(i, i + n).join('');
          for (const name of STRONG) {
            const hit =
              mode === 'substring'
                ? n === 1
                  ? joined.includes(name)
                  : joined === name
                : joined === name && isTarget(words, i, i + n);
            if (hit) found.add(name);
          }
        }
      }
    }
  }
  return [...found];
}

/** Tokens split on camelCase ("notifyViaWA" -> notify, via, wa) and on anything not a letter or digit. */
function shortTokens(s: string): string[] {
  const split = s
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return fold(split)
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== '');
}

/** Phrase rule: "Manage Meta Ads campaigns", "by Meta" -> meta; "publish to Threads" -> threads. */
function phraseMatches(s: string): string[] {
  const padded = ' ' + fold(s).replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  const has = (phrases: readonly string[]) => phrases.some((p) => padded.includes(' ' + p + ' '));
  const matched: string[] = [];
  if (has(META_PHRASES)) matched.push('meta');
  if (has(THREADS_PHRASES)) matched.push('threads');
  return matched;
}

/**
 * Toolkit slug/name rule.
 * Short names as whole tokens of slug or name ("WA Business", "ig_business"); "fb" also as a token
 * prefix ("fbads"). "threads" anywhere in the squeezed slug or name ("Email Threads"). "meta" when the
 * squeezed slug starts with it ("metaads", "meta_analysis") or it is a whole word of the name
 * ("Meta Workplace", "Workplace from Meta"; not "Meta-analysis toolkit").
 */
function slugNameMatches(slug: string, name: string): string[] {
  const tokens = [...shortTokens(slug), ...shortTokens(name)];
  const matched: string[] = SHORT.filter((short) =>
    tokens.some((t) => t === short || (short === 'fb' && t.startsWith('fb'))),
  );
  const sl = squeeze(fold(slug));
  const nm = squeeze(fold(name));
  if (sl.includes('threads') || nm.includes('threads')) matched.push('threads');
  const nameWords = fold(name)
    .split(/\s+/)
    .map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ''));
  if (sl.startsWith('meta') || nameWords.includes('meta')) matched.push('meta');
  return matched;
}

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

export function toolkitExclusion(
  t: ComposioToolkitRecord,
  exceptions: readonly ExclusionException[] = COMPOSIO_EXCLUSION_EXCEPTIONS,
): string[] {
  if (exceptions !== COMPOSIO_EXCLUSION_EXCEPTIONS) validateExclusionExceptions(exceptions);
  const slug = String(t?.slug ?? '');
  const name = String(t?.name ?? '');
  const matched: string[] = [];
  if (BLOCKED_SLUGS.has(fold(slug))) matched.push('blocked-slug');

  const { strings, tooDeep } = walkStrings(t);
  // Slug and name also as text, in case either is not a string (a number slug is not walked).
  for (const s of [slug, name, ...strings.map((w) => w.value)]) {
    matched.push(...strongIn(s, 'substring'));
    if (!isUrl(s)) matched.push(...phraseMatches(s));
  }
  matched.push(...domainMatches(strings.map((w) => w.value)));
  matched.push(...slugNameMatches(slug, name));
  if (tooDeep) matched.push('too-deep');

  // A reviewed exception applies only to its exact slug AND squeezed folded name, and removes only
  // its name tokens; 'blocked-slug', domains and 'too-deep' can never be listed (validation).
  const removable = new Set<string>();
  const squeezedName = squeeze(fold(name));
  for (const ex of exceptions) {
    if (ex.toolkit.toLowerCase() === slug.toLowerCase() && squeeze(fold(ex.name)) === squeezedName) {
      for (const token of ex.tokens) removable.add(token);
    }
  }
  return unique(matched).filter((token) => !removable.has(token));
}

const TOOL_NAME_KEYS: ReadonlySet<string> = new Set(['slug', 'name', 'display_name']);

/** The tool rule of 2026-12-02 (see the file-top comment): rules 1-4 plus 'too-deep'. */
export function toolExclusion(
  t: ComposioToolRecord,
  toolExceptions: readonly ToolException[] = COMPOSIO_TOOL_EXCEPTIONS,
): string[] {
  if (toolExceptions !== COMPOSIO_TOOL_EXCEPTIONS) validateToolExceptions(toolExceptions);
  const { strings, tooDeep } = walkStrings(t);
  const matched: string[] = [];
  for (const w of strings) {
    if (w.isKey) continue;
    if (w.top !== null && TOOL_NAME_KEYS.has(w.top)) {
      matched.push(...strongIn(w.value, 'substring'), ...phraseMatches(w.value)); // rule 1
    }
    if (w.top === 'slug') matched.push(...toolSlugShortMatches(w.value)); // rule 1b (review r3)
    if (w.top === 'description') {
      matched.push(...strongIn(w.value, 'target'), ...phraseMatches(w.value)); // rule 4
    }
    if (w.endpoint && isUrl(w.value)) matched.push(...strongIn(w.value, 'substring')); // rule 2
  }
  matched.push(...domainMatches(strings.map((w) => w.value))); // rules 2 and 3
  if (tooDeep) matched.push('too-deep');

  // Removable name tokens: only an exact reviewed tool exception (toolkit AND tool slug). A toolkit
  // exception is NOT inherited: it says the toolkit is not a gateway, but its tools that name or
  // target the app (VIDIQ_MCP_VIDIQ_INSTAGRAM_PUBLISH_REEL) stay blocked. Domains and 'too-deep'
  // are never listed (validation).
  const toolkit = toolSlugOfToolkit(t);
  const toolSlug = String(t?.slug ?? '').toLowerCase();
  const removable = new Set<string>();
  for (const ex of toolExceptions) {
    if (ex.toolkit.toLowerCase() === toolkit && ex.tool.toLowerCase() === toolSlug) {
      for (const token of ex.tokens) removable.add(token);
    }
  }
  return unique(matched).filter((token) => !removable.has(token));
}

// ---------------------------------------------------------------------------------------------
// The call door (S3 a): the arguments of one tool call.

export type ArgumentExclusionWhy = 'address' | 'domain' | 'app_value' | 'app_key';

const MAX_ARG_DEPTH = 64;
/** A value of at most this many tokens is a value ("Facebook Ads"), longer is free text. */
const MAX_VALUE_TOKENS = 3;

/** A token holds a strong name or equals a short name ("whatsapp", "fbpage", "wa", "ig"). */
function appToken(token: string): boolean {
  return STRONG.some((name) => token.includes(name)) || (SHORT as readonly string[]).includes(token);
}

/** An address of a blocked app: a scheme naming it ("whatsapp:+1…", "fb-messenger:42", "slack:C0"). */
function isAppAddress(value: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(fold(value).trim());
  return scheme !== null && appToken(squeeze(scheme[1] as string));
}

function isAppValue(value: string): boolean {
  const tokens = fold(value)
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== '');
  return tokens.length > 0 && tokens.length <= MAX_VALUE_TOKENS && tokens.some(appToken);
}

/** Empty values ('', [], {}, null, undefined) do not make an app-named key a refusal. */
function isPresent(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/**
 * The first blocked app in the arguments of a tool call, or null. Each string value is read as an
 * address, then a host, then a short value (at most 3 tokens: a mention in free text is not refused);
 * each key with a present value is read as an app-named key (split on '_', '-', '.' and camelCase).
 * Nested deeper than 64 levels is refused. The result names the path only, never the value.
 */
export function argumentExclusion(args: unknown): { path: string; why: ArgumentExclusionWhy } | null {
  const seen = new WeakSet<object>();
  const at = (path: string) => (path === '' ? '<args>' : path);
  const visit = (value: unknown, path: string, depth: number): { path: string; why: ArgumentExclusionWhy } | null => {
    if (typeof value === 'string') {
      if (isAppAddress(value)) return { path: at(path), why: 'address' };
      if (domainMatches([value]).length > 0) return { path: at(path), why: 'domain' };
      if (isAppValue(value)) return { path: at(path), why: 'app_value' };
      return null;
    }
    if (value === null || typeof value !== 'object') return null;
    if (depth > MAX_ARG_DEPTH) return { path: '<too deep>', why: 'app_value' };
    if (seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const hit = visit(value[i], `${path}[${i}]`, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const child = path === '' ? key : `${path}.${key}`;
      if (isPresent(obj[key]) && shortTokens(key).some(appToken)) return { path: child, why: 'app_key' };
      const hit = visit(obj[key], child, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return visit(args, '', 0);
}

export function isExcludedToolkit(t: ComposioToolkitRecord, exceptions?: readonly ExclusionException[]): boolean {
  return toolkitExclusion(t, exceptions).length > 0;
}

export function isExcludedTool(t: ComposioToolRecord): boolean {
  return toolExclusion(t).length > 0;
}

export class ComposioExcludedError extends Error {
  readonly code = 'COMPOSIO_EXCLUDED' as const;
  constructor(
    readonly slug: string,
    readonly matched: string[],
  ) {
    super(`Composio ${slug} is refused: blocked app (${matched.join(', ')})`);
    this.name = 'ComposioExcludedError';
  }
}

export interface ComposioCatalogFilterResult<K extends ComposioToolkitRecord, T extends ComposioToolRecord> {
  toolkits: K[];
  tools: T[];
  excludedToolkits: { slug: string; matched: string[] }[];
  excludedTools: { slug: string; toolkit: string; matched: string[] }[];
}

/** Door (a): the catalog script (S1b) calls this before it writes the snapshot. */
export function filterComposioCatalog<K extends ComposioToolkitRecord, T extends ComposioToolRecord>(
  input: { toolkits: readonly K[]; tools: readonly T[] },
  exceptions?: readonly ExclusionException[],
): ComposioCatalogFilterResult<K, T> {
  const toolkits: K[] = [];
  const excludedToolkits: { slug: string; matched: string[] }[] = [];
  for (const tk of input.toolkits) {
    const matched = toolkitExclusion(tk, exceptions);
    if (matched.length > 0) excludedToolkits.push({ slug: tk.slug, matched });
    else toolkits.push(tk);
  }
  const excludedSlugs = new Set(excludedToolkits.map((e) => String(e.slug ?? '').toLowerCase()));
  const keptSlugs = new Set(toolkits.map((k) => String(k.slug ?? '').toLowerCase()));

  const tools: T[] = [];
  const excludedTools: { slug: string; toolkit: string; matched: string[] }[] = [];
  for (const tool of input.tools) {
    const matched = toolExclusion(tool);
    const tk = toolSlugOfToolkit(tool);
    if (excludedSlugs.has(tk)) matched.push(`toolkit:${tk}`);
    else if (!keptSlugs.has(tk)) matched.push('toolkit:unknown');
    if (matched.length > 0) excludedTools.push({ slug: tool.slug, toolkit: tk, matched });
    else tools.push(tool);
  }
  return { toolkits, tools, excludedToolkits, excludedTools };
}

/** Door (b): session creation (S2) calls this before any session exists. */
export function assertComposioSessionAllowed(
  input: { toolkit: ComposioToolkitRecord; tools: readonly ComposioToolRecord[] },
  exceptions?: readonly ExclusionException[],
): void {
  const { toolkit } = input;
  const tkMatched = toolkitExclusion(toolkit, exceptions);
  if (tkMatched.length > 0) throw new ComposioExcludedError(toolkit.slug, tkMatched);
  const tkSlug = String(toolkit.slug ?? '').toLowerCase();
  for (const tool of input.tools) {
    const matched = toolExclusion(tool);
    if (matched.length > 0) throw new ComposioExcludedError(tool.slug, matched);
    if (toolSlugOfToolkit(tool) !== tkSlug) {
      throw new ComposioExcludedError(tool.slug, ['toolkit:mismatch']);
    }
  }
}
