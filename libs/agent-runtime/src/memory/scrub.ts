/**
 * The scrubber: what may be embedded, and what may never be.
 *
 * Sensitive values live on the exact-match side only. But a memory nobody can retrieve is worthless, so the design is
 * *embed the topic, serve the value*:
 *
 *   content     "caller: I am allergic to penicillin"   never embedded
 *   embed_text  "caller: I am allergic to a medication" embedded
 *
 * The surrounding words carry the topic. Only the sensitive span is replaced,
 * and it is replaced with a DESCRIPTIVE phrase rather than deleted or reduced
 * to an opaque marker. That is not cosmetic: the rendered phrase is literally
 * what gets vectorised, so the token vocabulary determines retrieval quality.
 * Measured during scoping — a record rendered as "...a drug allergy" scores
 * cos 0.62 against "what allergy is on file for me?" versus 0.10 against
 * unrelated text. `<X1>` would score neither.
 *
 * DELIBERATELY NO LLM. A model that misses a span embeds PII silently and
 * irreversibly. Every rule here is a deterministic regex whose output is
 * stored alongside the row, so what was embedded is auditable after the fact.
 *
 * FAILS CLOSED. If sensitive-looking material survives the rules, `safe` is
 * false and the caller must not embed the row at all. A row that is
 * keyword-only has degraded recall; a row that leaked has a breach.
 */

export type ScrubCategory =
  | 'EMAIL'
  | 'PHONE'
  | 'ID_NUMBER'
  | 'DOB'
  | 'DOSAGE'
  | 'AMOUNT'
  | 'ALLERGEN'
  | 'MEDICATION';

/**
 * Who a person is and where they live. Redacted from embeddable text like
 * every other category, but deliberately NOT part of `ScrubCategory`, which is
 * the exact-fact side: the values `findSensitiveSpans` reads back and the fact
 * gate can state. Kept apart so nothing typed on `ScrubCategory` changes.
 */
export type IdentityCategory = 'NAME' | 'ADDRESS';

/** Everything the scrubber redacts. */
export type RedactionCategory = ScrubCategory | IdentityCategory;

/**
 * The category vocabulary.
 *
 * `token` is the internal marker used while scrubbing and for the residual-risk
 * check. `renders` is the English phrase substituted into the embeddable text —
 * this is the part that has to carry meaning, because it is what the embedding
 * model actually sees.
 */
export const SCRUB_VOCABULARY: ReadonlyArray<{
  category: RedactionCategory;
  token: string;
  renders: string;
  why: string;
}> = [
  { category: 'EMAIL',      token: '«EMAIL»',      renders: 'an email address',      why: 'Directly identifying; also a login handle.' },
  { category: 'PHONE',      token: '«PHONE»',      renders: 'a phone number',        why: 'Directly identifying and the primary key of a voice product.' },
  { category: 'ID_NUMBER',  token: '«ID_NUMBER»',  renders: 'an identification number', why: 'Aadhaar, PAN, passport, NHS, SSN. Irreversible harm if recovered.' },
  { category: 'DOB',        token: '«DOB»',        renders: 'a date of birth',       why: 'Identifying in combination; a standard identity-verification factor.' },
  { category: 'DOSAGE',     token: '«DOSAGE»',     renders: 'a medication dosage',   why: 'Health data. Named explicitly in the standing rule.' },
  { category: 'AMOUNT',     token: '«AMOUNT»',     renders: 'a monetary amount',     why: 'Financial detail; named explicitly in the standing rule.' },
  { category: 'ALLERGEN',   token: '«ALLERGEN»',   renders: 'a medication',          why: 'Health data. Renders as "a medication" so "allergic to ___" keeps its meaning.' },
  { category: 'MEDICATION', token: '«MEDICATION»', renders: 'a medication',          why: 'Health data; reveals condition by inference.' },
  { category: 'NAME',       token: '«NAME»',       renders: 'a name',                why: 'Directly identifying. A name plus a topic is a profile of a person.' },
  { category: 'ADDRESS',    token: '«ADDRESS»',    renders: 'an address',            why: 'Locates a person; with a name it identifies them.' },
];

const RENDER = new Map(SCRUB_VOCABULARY.map((v) => [v.token, v.renders]));
const TOKEN = new Map(SCRUB_VOCABULARY.map((v) => [v.category, v.token]));

const EXACT_CATEGORIES: ReadonlySet<RedactionCategory> = new Set<ScrubCategory>([
  'EMAIL', 'PHONE', 'ID_NUMBER', 'DOB', 'DOSAGE', 'AMOUNT', 'ALLERGEN', 'MEDICATION',
]);

function isExactCategory(category: RedactionCategory): category is ScrubCategory {
  return EXACT_CATEGORIES.has(category);
}

export interface ScrubResult {
  /** Embeddable text. Safe to vectorise ONLY when `safe` is true. */
  text: string;
  /** Token form, before rendering. Stored/inspected when auditing a leak. */
  tokenized: string;
  /** Which categories were found and replaced. */
  categories: RedactionCategory[];
  /** False means: do not embed this row at all. */
  safe: boolean;
  /** Why it was judged unsafe. Empty when safe. */
  unresolved: string[];
}

// ── Word lists for the identity rules ──────────────────────────────────────
//
// A name has no shape a regex can see, so the NAME rules are anchored on what
// surrounds one (a cue such as "my name is", a capital mid-sentence) and these
// lists say which words after a cue are ordinary English rather than a name.
// Every list errs the same way: a word missing from STOPWORDS is redacted as
// "a name" (recall degrades), never the other way round.

/** Lower case, straight apostrophe. A STOPWORD ends a NAME value after a cue. */
const STOPWORDS: ReadonlySet<string> = new Set(`
a an the this that these those some any all each every no none both either neither another other such
what which whose whatever whichever who whom whoever
i me my mine myself we us our ours ourselves you your yours yourself he him his himself she her hers herself
it its itself they them their theirs themselves one someone somebody anyone anybody everyone everybody
nobody noone something anything everything nothing
i'm i'd i've i'll it's that's there's here's what's who's where's how's let's you're you've you'll you'd
we're we've we'll we'd they're they've they'll they'd he's she's he'd she'd he'll she'll isn't aren't
wasn't weren't don't doesn't didn't can't cannot couldn't won't wouldn't shouldn't haven't hasn't hadn't
im ive ill dont cant wont isnt thats whats lets youre
about above across after against along among around at before behind below beneath beside besides between
beyond by despite down during except for from in inside into like near of off on onto out outside over past
per since than through throughout till to toward towards under until up upon via with within without
regarding re
and or but nor so yet because if unless while whereas although though when whenever where wherever why how
whether as then once also too plus
am is are was were be been being do does did done doing have has had having will would shall should can
could may might must ought need needs get got gets getting go goes going gone went come comes coming came
not just only really very quite still already even again always never ever often sometimes usually
currently actually basically probably maybe perhaps definitely certainly sure surely here there now today
tonight tomorrow yesterday soon later early late back away home ok okay alright yes yeah yep nope please
thanks thank sorry well hey hi hello bye goodbye almost rather pretty enough more most less least much many
few lot lots bit kind sort honestly generally strictly technically literally seriously exactly totally
completely fully absolutely right left straight first last next new old same different own else instead
anyway anytime asap whenever
morning mornings afternoon afternoons evening evenings night nights noon midnight day days week weeks
weekend weekends month months year years time times minute minutes hour hours
monday tuesday wednesday thursday friday saturday sunday january february march july september october
november december
allergic asleep awake pregnant diabetic asthmatic epileptic vegetarian vegan available unavailable free busy
fine good great better worse best sick ill unwell tired hungry thirsty happy unhappy sad upset angry
annoyed frustrated disappointed worried concerned nervous scared afraid anxious excited glad pleased
grateful thankful satisfied certain unsure confused lost stuck ready finished interested calling looking
trying wondering hoping thinking checking booking cancelling canceling rescheduling running waiting
leaving visiting travelling traveling moving planning working feeling asking ringing phoning writing
reaching following staying living regular existing returning married single divorced widowed retired
unemployed employed self-employed student disabled deaf blind flexible open closed easy hard difficult
possible impossible important urgent correct wrong perfect confirmed booked cancelled canceled scheduled
sorted fixed true false real serious wonderful nice helpful amazing awesome excellent fantastic
terrible awful bad ridiculous cheap expensive nearby far close raining cold hot warm quick slow fast
short long big small little full empty half whole able unable allowed supposed meant due alone together
two three four five six seven eight nine ten second third
name names called call known address number phone email mobile
mr mrs ms mx miss dr prof shri sri smt sir madam maam ma'am mam dear welcome namaste namaskar
vanakkam team guys folks doctor doc speak talk speaking talking ask asking appointment appointments
bookings session sessions consultation book reservation reserved registered listed
son daughter wife husband mother father mom mum mummy dad daddy brother sister partner friend boyfriend
girlfriend fiance fiancee child children kid kids baby grandson granddaughter grandmother grandfather
grandma grandpa nan nana aunt aunty auntie uncle cousin nephew niece colleague boss manager neighbour
neighbor flatmate roommate spouse landlord tenant
customer customers client clients patient patients caller agent assistant user staff reception
receptionist desk office clinic salon shop store help support service services line message text slot
slots visit request question query issue problem change update reminder reference order delivery payment
refund invoice receipt account file record details info information form
sign click tap press wait park parking stay hold
`.trim().split(/\s+/));

/**
 * Sentence-initial words that a trailing comma does not make a vocative:
 * "Sure, ...", "Unfortunately, ...". The vocative rule exempts these, every
 * STOPWORD and every CAPS_ALLOW word.
 */
const INTERJECTIONS: ReadonlySet<string> = new Set(`
yes yeah yep no nope sure thanks thank hello hi hey sorry unfortunately however great perfect okay ok
alright right well so also absolutely certainly definitely excellent wonderful lovely brilliant awesome cool
fine good noted understood got done booked confirmed sorted fantastic amazing apologies actually basically
honestly firstly secondly thirdly finally lastly additionally meanwhile otherwise instead alternatively
currently typically usually normally generally today tomorrow yesterday tonight now then next first last
please welcome congratulations cheers bye goodbye oh ah hmm um uh wow oops indeed exactly true besides plus
again anyway anyways still yet but and or unless if when since because after before once while although
though regards best kind warm dear morning afternoon evening namaste sir madam note remember reminder
important update complete completed nice happy glad hopefully luckily fortunately sadly surprisingly
ideally obviously clearly naturally personally frankly seriously similarly likewise however therefore thus
hence accordingly consequently furthermore moreover nevertheless nonetheless regardless sometimes often
recently earlier later soon there here this that let
`.trim().split(/\s+/));

/**
 * Capitalised words that are not names when they appear mid-sentence. Case-sensitive: "May" is allowed, so "Thanks,
 * May." is a known miss. "Kumari" is a cue but deliberately absent here and from STOPWORDS: it is far more often a
 * surname ("Sunita Kumari") than a title.
 */
const CAPS_ALLOW: ReadonlySet<string> = new Set(`
Monday Tuesday Wednesday Thursday Friday Saturday Sunday Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun
January February March April May June July August September October November December
Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec
Mr Mrs Ms Mx Miss Dr Prof Shri Sri Smt Sir Madam Ma'am Maam
English Hindi Kannada Tamil Telugu Malayalam Marathi Bengali Gujarati Punjabi Urdu Odia Assamese Konkani
Sanskrit French Spanish German Arabic Chinese Mandarin Japanese Korean Portuguese Italian Russian
Ok Okay Yes No
`.trim().split(/\s+/));

const VOCATIVE_EXEMPT: ReadonlySet<string> = new Set([
  ...STOPWORDS,
  ...INTERJECTIONS,
  ...[...CAPS_ALLOW].map((w) => w.toLowerCase()),
]);

/** Lower case, straight apostrophe, so one list serves ' and ’. */
function norm(word: string): string {
  return word.toLowerCase().replace(/’/g, "'");
}

const RELATIONS =
  "son|daughter|wife|husband|mother|father|mom|mum|mummy|dad|daddy|brother|sister|partner|friend|boyfriend|" +
  "girlfriend|fiance|fiancee|child|kid|baby|grandson|granddaughter|grandmother|grandfather|grandma|grandpa|" +
  "nan|nana|aunt|aunty|auntie|uncle|cousin|nephew|niece|colleague|boss|manager|neighbour|neighbor|flatmate|" +
  "roommate|spouse|landlord|tenant|mother-in-law|father-in-law|son-in-law|daughter-in-law|sister-in-law|brother-in-law";

/** Every phrase after which the next 1–3 words are taken to be a name. */
const NAME_CUES = [
  "(?:sur|nick)?name(?:[ \\t]+(?:is|was)|[ \\t]*:|['’]s)",
  'call[ \\t]+me',
  'this[ \\t]+is',
  "it['’]?s", // speech-to-text writes "it's priya" as "its priya", as it writes "I'm" as "im"
  'i[ \\t]+am',
  "i['’]m",
  'im',
  'myself',
  '(?:i[ \\t]+go|goes)[ \\t]+by',
  'known[ \\t]+as',
  '(?:mrs|mr|ms|mx|miss|dr|prof|shri|sri|smt|kumari)\\.?',
  '(?:booked|booking|reserved|registered|listed|appointment|is)[ \\t]+under(?:[ \\t]+the[ \\t]+name(?:[ \\t]+of)?)?',
  '(?:under|in)[ \\t]+the[ \\t]+name(?:[ \\t]+of)?',
  `my[ \\t]+(?:${RELATIONS})`,
  '(?:hi|hello|hey|dear|thanks|thank[ \\t]+you|bye|goodbye|good[ \\t]+(?:morning|afternoon|evening|night)|welcome(?:[ \\t]+back)?|namaste|namaskar|vanakkam|sorry)',
  '(?:speak|talk|speaking|talking)[ \\t]+(?:to|with)',
  'ask(?:ing)?[ \\t]+for',
  '(?:appointment|booking|session|consultation|booked|book[ \\t]+me)[ \\t]+with',
].join('|');

/** A word that may be a name: letters, then letters, apostrophes or hyphens. */
const NAME_WORD = "[A-Za-z][A-Za-z'’-]{0,29}";

/** A capitalised word: "Priya", "O'Brien", "D'Souza", "Jean-Luc", "McDonald". */
const CAP_WORD = "(?:[OD]['’])?[A-Z][a-z][A-Za-z]*(?:['’-][A-Za-z]+)*";

const STREET_WORDS =
  'street|st|road|rd|avenue|ave|lane|ln|cross|nagar|layout|colony|sector|block|marg|salai|vihar|enclave|' +
  'apartments?|apts|residency|towers?|boulevard|blvd|highway|hwy|chowk|gali|mohalla|extension|stage|phase|' +
  'society|complex|building|bldg|villas?|gardens|heights|terrace';
const STREET_WORD_RE = new RegExp(`\\b(?:${STREET_WORDS})\\b`, 'i');

/**
 * After a house number these mean a time or a quantity, not an address —
 * unless a street word follows at once: "12 mg" is a dose, "12 MG Road" is not.
 */
const NOT_A_HOUSE_NUMBER =
  'am|pm|hrs?|hours?|mins?|minutes?|mg|ml|kg|km|days?|weeks?|months?|years?|people|persons?|tickets?|items?|times|x';

/** ", Indiranagar, Bangalore 560038": up to three locality words, only when a 6-digit PIN closes them. */
const LOCALITY_PIN = "(?:(?:(?:[ \\t]*[,-][ \\t]*|[ \\t]+)[A-Za-z][\\w'’.]*){0,3}(?:[ \\t]*[,-][ \\t]*|[ \\t]+)\\d{6}(?!\\d))?";

const ORDINAL_WORDS = 'cross|main|block|stage|phase|sector|avenue|street|road|floor|lane';
const ORDINAL = `\\d{1,3}(?:st|nd|rd|th)[ \\t]+(?:${ORDINAL_WORDS})(?:[ \\t]+(?:road|street))?\\b`;

/** "email address is" and its kin are not a postal address. Shared by the cue rule and its residual. */
const NOT_EMAIL_ADDRESS = "(?<!(?:e-?mail|ip|web|website|mac)[ \\t]*)";

const ADDRESS_STRONG_CUE =
  `${NOT_EMAIL_ADDRESS}\\baddress(?:[ \\t]+(?:is|was)|[ \\t]*[:=])` +
  '|\\b(?:live|living|lives|stay|staying|stays|reside|residing|resides)[ \\t]+(?:at|in|on)\\b';
const ADDRESS_WEAK_CUE =
  '\\b(?:deliver|delivery|ship|send|post|courier|dispatch)' +
  '(?:[ \\t]+(?:it|this|that|them|these|those|me|us|everything|(?:the|my|our|your)[ \\t]+[A-Za-z]+))?[ \\t]+to\\b' +
  '|\\bpick(?:[ \\t]+me)?[ \\t]+up[ \\t]+(?:from|at)\\b|\\bpick-?up[ \\t]+(?:from|at)\\b|\\blocated[ \\t]+at\\b';

/** An address value is at most this long. */
const ADDRESS_MAX_CHARS = 160;
/** A weak cue ("deliver it to") captures only if a digit or a street word is this close. */
const WEAK_CUE_WINDOW = 40;

type Span = [start: number, end: number];

interface Rule {
  category: RedactionCategory;
  pattern: RegExp;
  group?: number;
  /**
   * Narrow one match to the spans that really are the value. Given the span of
   * `group` (or the whole match). An empty array means "no value here".
   * `unresolved` makes the whole row unsafe: a value whose end is unknown.
   */
  refine?: (text: string, span: Span, match: RegExpMatchArray, unresolved: (why: string) => void) => Span[];
  /** A NAME hidden where it is found, never propagated to other copies of its words. */
  local?: boolean;
}

/** Word spans inside [start, end) of `text`. */
function wordsIn(text: string, [start, end]: Span, shape = /[A-Za-z][A-Za-z'’-]*/g): Span[] {
  const out: Span[] = [];
  for (const m of text.slice(start, end).matchAll(shape)) {
    out.push([start + m.index!, start + m.index! + m[0].length]);
  }
  return out;
}

/** True when nothing but spaces stands between `at` and the start of a sentence. */
function atSentenceStart(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (text[i] === ' ' || text[i] === '\t')) i -= 1;
  return i < 0 || '.!?:;\n\r'.includes(text[i]);
}

/**
 * Cue value: the words up to the first STOPWORD. It never ends inside a token:
 * "it's priya99" hides "priya99", not "priya" with "99" left beside the marker.
 */
function untilStopword(text: string, span: Span): Span[] {
  const taken: Span[] = [];
  for (const w of wordsIn(text, span)) {
    const word = norm(text.slice(w[0], w[1])).replace(/['-]+$/, '');
    if (!word || STOPWORDS.has(word)) break;
    taken.push([w[0], w[0] + word.length]);
  }
  if (!taken.length) return [];
  let end = taken[taken.length - 1][1];
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1;
  return [[taken[0][0], end]];
}

/** Postfix value ("yes priya here"): leading STOPWORDs dropped, the rest must all be names. */
function postfixName(text: string, span: Span): Span[] {
  const words = wordsIn(text, span).filter((w) => w[1] > w[0]);
  while (words.length && STOPWORDS.has(norm(text.slice(words[0][0], words[0][1])))) words.shift();
  if (!words.length) return [];
  if (words.some((w) => STOPWORDS.has(norm(text.slice(w[0], w[1]))))) return [];
  return [[words[0][0], words[words.length - 1][1]]];
}

/** A capitalised run: never its sentence-initial word, never a CAPS_ALLOW word. */
function capitalisedRun(text: string, span: Span): Span[] {
  const words = wordsIn(text, span, new RegExp(CAP_WORD, 'g'));
  if (words.length && atSentenceStart(text, words[0][0])) words.shift();
  const out: Span[] = [];
  let run: Span | null = null;
  for (const w of words) {
    if (CAPS_ALLOW.has(text.slice(w[0], w[1]).replace(/’/g, "'"))) {
      if (run) out.push(run);
      run = null;
      continue;
    }
    run = run ? [run[0], w[1]] : [w[0], w[1]];
  }
  if (run) out.push(run);
  return out;
}

/** A sentence-initial word is a name unless it, or the word before its 's ("Today's"), is exempt. */
function vocative(text: string, span: Span): Span[] {
  return VOCATIVE_EXEMPT.has(norm(text.slice(span[0], span[1])).replace(/'s$/, '')) ? [] : [span];
}

/** A full stop that ends a sentence. Sticky: tested at one index, never copies the text. */
const SENTENCE_END = /\.(?:[ \t]+[A-Z]|[ \t]*$)/y;

/** True when the character at `i` ends an address clause: a line end, ? !; a token, or a sentence-ending full stop. */
function endsClause(text: string, i: number): boolean {
  const c = text[i];
  if (c === '\n' || c === '\r' || c === '?' || c === '!' || c === ';' || c === '«') return true;
  if (c !== '.') return false;
  SENTENCE_END.lastIndex = i;
  return SENTENCE_END.test(text);
}

/**
 * Address value after a cue: to the first terminator, at most ADDRESS_MAX_CHARS.
 * A clause still running at the cap is redacted to the cap and makes the row
 * unsafe: its end is unknown, and the tail would otherwise be embedded.
 */
function addressValue(text: string, [start]: Span, match: RegExpMatchArray, unresolved: (why: string) => void): Span[] {
  const limit = Math.min(text.length, start + ADDRESS_MAX_CHARS);
  let end = start;
  while (end < limit && !endsClause(text, end)) end += 1;
  const capped = end === limit && limit < text.length && !endsClause(text, limit);
  while (end > start && /[ \t,.:-]/.test(text[end - 1])) end -= 1;
  if (end <= start) return [];
  const weak = match[2] !== undefined;
  if (weak) {
    const window = text.slice(start, start + WEAK_CUE_WINDOW);
    if (!/\d/.test(window) && !STREET_WORD_RE.test(window)) return [];
  }
  if (capped) unresolved(`an address ran past the ${ADDRESS_MAX_CHARS}-character cap, so its end is unknown`);
  return [[start, end]];
}

/**
 * Ordered rules. Order is load-bearing, not stylistic:
 *  - EMAIL first, or its digits get eaten by PHONE.
 *  - ALLERGEN and MEDICATION before every identity rule, so a name rule never
 *    consumes a health value or its trigger words ("I'm allergic to ...").
 *  - ADDRESS before DOSAGE, AMOUNT, DOB, ID_NUMBER and PHONE: "12 MG Road" is
 *    otherwise a DOSAGE, and a PIN code otherwise a refused digit run.
 *  - DOSAGE and AMOUNT before PHONE, or "500 mg" and "40000" look like numbers.
 *  - DOB before PHONE, or "12/03/1984" is consumed as a digit run.
 *  - ALLERGEN before MEDICATION, since "allergic to X" is the stronger signal.
 *  - Every NAME rule after every exact rule. A cue's value is "the next words",
 *    so a cue rule run first takes the label an exact rule needs: "it's Rs
 *    1500" became "it's «NAME» 1500" and the amount was embedded.
 *  - The capitalised and sentence-initial NAME rules last: they work on what
 *    is left, so they never split an address or an identifier.
 *  - The local sentence-initial rule after the propagating one, so a name the
 *    propagating rule can take still hides its other copies.
 *
 * No identity rule starts a value on a token («), so nothing already redacted
 * is captured twice.
 */
const RULES: ReadonlyArray<Rule> = [
  { category: 'EMAIL', pattern: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g },

  // "allergic to penicillin", "allergy to nuts", "allergies: penicillin"
  // [ \t] not \s: `\s` crosses newlines, so "allergic to penicillin\nagent:"
  // captured "penicillin agent" as the allergen. Harmless when redacting (it
  // hides more), wrong when the same rule is used to READ the value back.
  // `(?:[ \t]*to)?[ \t:]+`, not `[ \t]*(?:to)?[ \t:]+`: the same language, but
  // two quantifiers that can split one whitespace run cost O(n²) on it.
  { category: 'ALLERGEN', pattern: /\b(allerg(?:ic|y|ies)(?:[ \t]*to)?[ \t:]+)([A-Za-z][\w-]*(?:[ \t]+[a-z][\w-]*){0,2})/gi, group: 2 },

  // "taking amoxicillin", "prescribed metformin", "on warfarin"
  { category: 'MEDICATION', pattern: /\b(taking|prescribed|takes|on)\s+([A-Z][a-z]{4,}|amoxicillin|penicillin|metformin|warfarin|ibuprofen|paracetamol)\b/g, group: 2 },

  // "my address is ...", "I live at ...", "deliver it to ..." — the value runs
  // to the end of the clause. The cue words stay: they are the topic.
  {
    category: 'ADDRESS',
    pattern: new RegExp(`(?:(${ADDRESS_STRONG_CUE})|(${ADDRESS_WEAK_CUE}))(?=[ \\t]*(?:,[ \\t]*)?([^\\s«?!;.,]))`, 'gi'),
    group: 3,
    refine: addressValue,
  },

  // "221B Baker Street", "flat 302 prestige towers", "12 MG Road, Indiranagar, Bangalore 560038"
  {
    category: 'ADDRESS',
    pattern: new RegExp(
      '(?<![\\w\\/.:-])(?:(?:flat|house|door|plot|shop|apt|unit)[ \\t]*(?:(?:no\\.?|#)[ \\t]*)?|#[ \\t]*|no\\.[ \\t]*)?' +
        `\\d{1,5}[A-Za-z]?(?:\\/\\d{1,4})?(?![\\w\\/:])(?![ \\t]*(?:${NOT_A_HOUSE_NUMBER})\\b(?![ \\t]+(?:${STREET_WORDS})\\b))(?:[ \\t]*,)?` +
        `(?:[ \\t]+[A-Za-z0-9][\\w'’.-]*){0,3}?[ \\t]+(?:${STREET_WORDS})\\b${LOCALITY_PIN}`,
      'gi',
    ),
  },

  // "#45, 2nd Main, 4th Block", "3rd Cross"
  {
    category: 'ADDRESS',
    pattern: new RegExp(
      '(?<![\\w\\/.:-])(?:(?:(?:#|no\\.)[ \\t]*)?\\d{1,5}[A-Za-z]?(?:\\/\\d{1,4})?[ \\t]*,[ \\t]*)?' +
        `${ORDINAL}(?:[ \\t]*(?:,[ \\t]*)?${ORDINAL})*${LOCALITY_PIN}`,
      'gi',
    ),
  },

  // UK postcode "SW1A 1AA" (case-sensitive), then a labelled PIN or ZIP.
  { category: 'ADDRESS', pattern: /\b[A-Z]{1,2}\d[A-Z\d]?[ \t]?\d[A-Z]{2}\b/g },
  { category: 'ADDRESS', pattern: /\b(?:pin(?:[ \t]*code)?|pincode|postcode|post[ \t]+code|zip(?:[ \t]*code)?)[ \t]*(?:(?:is|:|-)[ \t]*)?(\d{5,6})\b/gi, group: 1 },

  { category: 'DOSAGE', pattern: /\b\d+(?:\.\d+)?\s?(?:mg|mcg|ml|g|iu|units?|tablets?)\b/gi },

  { category: 'AMOUNT', pattern: /(?:(?:[₹$£€]|\b(?:rs|inr|usd|gbp|eur)\.?)\s?\d[\d,]*(?:\.\d+)?)|(?:\b\d[\d,]*(?:\.\d+)?\s?(?:rupees|pounds|dollars|euros)\b)/gi },

  { category: 'DOB', pattern: /\b(?:\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{4})\b/gi },

  // Labelled identifiers, then bare alphanumeric ids (letters AND digits, 6+).
  // The captured value must contain a DIGIT. Without that lookahead the /i flag
  // makes [A-Z0-9-] match lowercase, so "policy number is AB12-9987" captured
  // the word "number" — redacting the wrong span, and reading back the wrong
  // value when the same rule is used for exact emission.
  // Each `\s*` after a keyword sits inside that keyword's optional group: three
  // free `\s*` split one whitespace run O(n³) ways ("account" + 4,000 spaces
  // took 82 s on the fact-gate path).
  { category: 'ID_NUMBER', pattern: /\b(?:aadhaar|aadhar|pan|passport|nhs|ssn|policy|account)\s*(?:(?:number|no\.?|#)\s*)?(?:(?:is|:)\s*)?((?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{3,})/gi, group: 1 },
  { category: 'ID_NUMBER', pattern: /\b(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,}-?[A-Z0-9]{3,}\b/g },

  // 7+ digits, optionally spaced/hyphenated. Last, so it cannot steal a date.
  { category: 'PHONE', pattern: /\+?\d[\d\s-]{6,}\d/g },

  // "my name is Priya Nair", "this is anjali", "dr mehta", "my son arjun"
  {
    category: 'NAME',
    pattern: new RegExp(`\\b(?:${NAME_CUES})(?![A-Za-z'’])(?=[ \\t]*(?:,[ \\t]*)?(${NAME_WORD}(?:[ \\t]+${NAME_WORD}){0,2}))`, 'gi'),
    group: 1,
    refine: untilStopword,
  },

  // "priya here", "Rahul Sharma this side", at the start of a clause.
  // Every "start of a clause / sentence" lookbehind below is gated by a
  // one-letter lookahead. Alone, the lookbehind is tried at every position and
  // rescans the whole whitespace run each time: 20,000 spaces cost 300 ms. The
  // gate runs it only where a word starts. Not bounded (`[ \t]{0,16}`): that
  // changes the meaning past 16 spaces, and the name leaked.
  {
    category: 'NAME',
    pattern: new RegExp(`(?=[A-Za-z])(?<=(?:^|[\\n\\r.!?:,;])[ \\t]*)(${NAME_WORD}(?:[ \\t]+${NAME_WORD})?)[ \\t]+(?:here|speaking|this[ \\t]+side)\\b`, 'gi'),
    group: 1,
    refine: postfixName,
  },

  // A capitalised run mid-sentence: "Thanks, Priya! Your haircut with Anita ..."
  {
    category: 'NAME',
    pattern: new RegExp(`(?<![A-Za-z0-9_'’«-])${CAP_WORD}(?:[ \\t]+${CAP_WORD}){0,5}(?![A-Za-z0-9_'’-])`, 'g'),
    refine: capitalisedRun,
  },

  // A sentence-initial name: "Priya, your appointment is confirmed.", "Priya's
  // booking reference is ...", "Neha and «NAME» are regulars".
  {
    category: 'NAME',
    pattern: new RegExp(
      `(?=[A-Z])(?<=(?:^|[\\n\\r.!?:;])[ \\t]*)(${CAP_WORD})` +
        `(?=[ \\t]*,|[ \\t]+(?:(?:and|&)[ \\t]+)?«NAME»|['’]s(?![A-Za-z]))`,
      'g',
    ),
    group: 1,
    refine: vocative,
  },

  // Any other sentence-initial capitalised word that is not ordinary English,
  // whatever follows it: "Priya adores ...", "Rohit tends to ...", "caller:
  // Ravi." — the shape a distilled fact takes. Open on purpose: a closed list of
  // subject verbs missed every verb nobody listed. Not before a colon, so a
  // label ("Allergy: ...") keeps its word. Local, so a noun taken by mistake
  // ("Haircut is Rs 400.") costs that one word, not every copy in the row.
  {
    category: 'NAME',
    pattern: new RegExp(`(?=[A-Z])(?<=(?:^|[\\n\\r.!?:;])[ \\t]*)(${CAP_WORD})(?![A-Za-z0-9_'’-])(?![ \\t]*:)`, 'g'),
    group: 1,
    refine: vocative,
    local: true,
  },
];

/** The rules `findSensitiveSpans` runs: the fact gate never pays for the identity rules. */
const EXACT_RULES = RULES.filter((rule) => isExactCategory(rule.category));

/** Every value span one rule finds in `text`, in order. */
function spansOf(rule: Rule, text: string, unresolved: (why: string) => void = () => {}): Span[] {
  // Fresh regex per call: the shared /g literals carry lastIndex between
  // uses, which silently skips matches on the second call. The `d` flag gives
  // each group its own indices, so a value is replaced where it IS, not where
  // its letters first occur ("my name is nam" has "nam" inside "name").
  const flags = rule.pattern.flags.includes('d') ? rule.pattern.flags : `${rule.pattern.flags}d`;
  const pattern = new RegExp(rule.pattern.source, flags);
  const out: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    const at: Span | undefined =
      rule.group === undefined ? [match.index!, match.index! + match[0].length] : match.indices?.[rule.group];
    if (!at || at[1] <= at[0]) continue;
    const pieces = rule.refine ? rule.refine(text, [at[0], at[1]], match, unresolved) : [at];
    for (const piece of pieces) if (piece[1] > piece[0]) out.push(piece);
  }
  return out;
}

const NAME_TOKEN = '«NAME»';

/**
 * Words that say a name is being given: "my name", "surname", "name is",
 * "name:", and the "its" cue with the capture rule's own boundary, so "its
 * will smith" (the cue stops at the STOPWORD "will") is refused, not embedded.
 */
const NAME_MENTION =
  /\b(?:(?:my|first|last|full|middle|maiden)[ \t]+name|(?:sur|nick)[ \t]?name|name(?:[ \t]+(?:is|was)|[ \t]*:|['’]s)|it['’]?s(?![A-Za-z'’]))/gi;
const NAME_MENTION_TAIL = /(?:[ \t]+(?:is|was)|[ \t]*:|['’]s)?/y;
const HONORIFIC_BEFORE_NAME = /(?:mrs|mr|ms|mx|miss|dr|prof|shri|sri|smt)\.?[ \t]+/iy;

/**
 * Where the name a mention announces should start: past "is", ":" or "'s",
 * spaces, one comma, spaces, and one honorific ("Name: Mrs. «NAME»"). A loop,
 * not one regex: two space runs around an optional comma backtrack in O(n²).
 */
function afterNameMention(t: string, i: number): number {
  NAME_MENTION_TAIL.lastIndex = i;
  if (NAME_MENTION_TAIL.test(t)) i = NAME_MENTION_TAIL.lastIndex;
  while (t[i] === ' ' || t[i] === '\t') i += 1;
  if (t[i] === ',') i += 1;
  while (t[i] === ' ' || t[i] === '\t') i += 1;
  HONORIFIC_BEFORE_NAME.lastIndex = i;
  if (HONORIFIC_BEFORE_NAME.test(t)) i = HONORIFIC_BEFORE_NAME.lastIndex;
  return i;
}

/**
 * The words of the captured names, for the propagation pass. Lower case,
 * straight apostrophe, possessive dropped; hyphen and apostrophe parts too.
 */
function nameWords(values: string[]): Set<string> {
  const out = new Set<string>();
  const add = (w: string) => {
    if (w.length >= 2 && !STOPWORDS.has(w)) out.add(w);
  };
  for (const value of values) {
    for (const raw of value.split(/[ \t]+/)) {
      const word = norm(raw).replace(/'s$/, '').replace(/^['-]+|['-]+$/g, '');
      add(word);
      for (const part of word.split(/['-]/)) add(part);
    }
  }
  return out;
}

/**
 * Hide every other copy of a captured name: "caller: priya nair\nagent:
 * Thanks, Priya Nair." The agent's capitalised copy was caught; the caller's
 * lower-case one has no cue. One linear pass over the words, never inside a
 * token.
 */
function propagateNames(text: string, names: Set<string>): string {
  if (!names.size) return text;
  return text.replace(/(?<![«A-Za-z0-9_'’-])[A-Za-z][A-Za-z'’-]*/g, (word) => {
    const lower = norm(word);
    const stem = lower.replace(/'s$/, '');
    if (names.has(stem)) return NAME_TOKEN + word.slice(stem.length);
    if (!lower.includes('-')) return word;
    return word
      .split('-')
      .map((part) => (names.has(norm(part).replace(/'s$/, '')) ? NAME_TOKEN : part))
      .join('-');
  });
}

/**
 * Residual-risk checks, run on the TOKENIZED text after every rule.
 *
 * These are the fail-closed half. A rule set can only match what it anticipated;
 * these ask the complementary question — does anything sensitive-looking
 * survive? If so the row is not embedded at all.
 */
const RESIDUAL: ReadonlyArray<{ test: (tokenized: string) => boolean; why: string }> = [
  {
    test: (t) => /\d{5,}/.test(t),
    why: 'a run of 5 or more digits survived scrubbing',
  },
  {
    test: (t) => /\b\d{1,2}[\/-]\d{1,2}\b/.test(t),
    why: 'a date-like fragment survived scrubbing',
  },
  {
    // Deliberately blunt: any mention of an allergy where no allergen token was
    // produced means a rule failed to fire, and the value may still be sitting
    // in the text. Written as a predicate rather than one regex because the
    // regex form was defeated by backtracking — `(?:to)?` matched empty, so the
    // negative lookahead checked the wrong position and the guard silently
    // passed. That is the failure mode this whole file exists to prevent.
    //
    // Over-conservative on purpose: "I have no allergies" is also refused. The
    // cost is one row that is keyword-only. The cost of the other error is a
    // health fact in a reversible vector.
    test: (t) => /\ballerg/i.test(t) && !t.includes('«ALLERGEN»'),
    why: 'an allergy is mentioned but no allergen was captured',
  },
  {
    // "my name is not on the list" names no one, and is refused anyway: a cue
    // the rules saw and could not resolve. Checked per mention, not per row:
    // "is there a «NAME» anywhere?" was answered by an unrelated word ("Glow"
    // in "Glow salon") and the caller's "my name is will smith" was embedded.
    test: (t) => {
      for (const m of t.matchAll(NAME_MENTION)) {
        if (!t.startsWith(NAME_TOKEN, afterNameMention(t, m.index! + m[0].length))) return true;
      }
      return false;
    },
    why: 'a name is mentioned but none was captured',
  },
  {
    test: (t) =>
      new RegExp(
        '\\b(?:my|our|his|her|their|home|delivery|billing|shipping|postal|full|new)[ \\t]+address\\b' +
          `|${NOT_EMAIL_ADDRESS}\\baddress(?:[ \\t]+(?:is|was)|[ \\t]*:)` +
          '|\\b(?:live|living|lives|stay|staying|stays|reside|residing|resides)[ \\t]+(?:at|in|on)\\b',
        'i',
      ).test(t) && !t.includes('«ADDRESS»'),
    why: 'an address is mentioned but none was captured',
  },
  {
    // An all-capital name ("Booking for PRIYA NAIR") has no shape the NAME
    // rules read: every one of them needs a capital followed by lower case.
    // Two or more all-capital words in a row are refused: three or more
    // capitals each, an apostrophe or hyphen allowed inside ("O'BRIEN"),
    // separated by spaces or a comma ("NAIR, PRIYA"), with single-letter
    // initials allowed between them ("PRIYA K. NAIR"). Tokens never match.
    test: (t) =>
      /(?<![«\w])[A-Z](?:['’-]?[A-Z]){2,}(?:(?:[ \t]*,[ \t]*|[ \t]+)(?:[A-Z]\.?(?:[ \t]*,[ \t]*|[ \t]+))*[A-Z](?:['’-]?[A-Z]){2,})+(?![»\w])/.test(t),
    why: 'a run of all-capital words survived scrubbing',
  },
  {
    // The rules read ASCII English. A name in Devanagari or an accented
    // "José" is invisible to every one of them, so such a row is not embedded.
    test: (t) => /(?![A-Za-z])\p{L}|(?![0-9])\p{Nd}/u.test(t),
    why: 'text in a script the rules cannot read',
  },
];

export function scrub(raw: string): ScrubResult {
  let text = raw;
  const categories = new Set<RedactionCategory>();
  const names: string[] = [];
  const flagged = new Set<string>();
  // « and » are the scrubber's own. The residuals read a «NAME» after a cue as
  // proof the name was hidden, so one the caller typed ("my name is «NAME»
  // will smith") forged that proof. Raw text, before any replacement.
  if (/[«»]/.test(raw)) flagged.add('the input holds a marker character (« or ») that only the scrubber may write');

  for (const rule of RULES) {
    const token = TOKEN.get(rule.category)!;
    const identity = !isExactCategory(rule.category);
    let out = '';
    let cursor = 0;
    const spans = spansOf(rule, text, (why) => flagged.add(why)).sort((a, b) => a[0] - b[0]);
    for (const [start, end] of spans) {
      if (start < cursor) continue; // overlaps a span this rule already took
      if (identity && text[start] === '«') continue;
      // Keep the trigger words ("allergic to", "taking") — they are the topic,
      // and stripping them would destroy the very signal retrieval needs.
      if (rule.category === 'NAME' && !rule.local) names.push(text.slice(start, end));
      out += text.slice(cursor, start) + token;
      cursor = end;
      categories.add(rule.category);
    }
    text = out + text.slice(cursor);
  }

  text = propagateNames(text, nameWords(names));
  text = text.replace(/«(NAME|ADDRESS)»(?:[ \t]+«\1»)+/g, '«$1»');

  const unresolved = [...flagged, ...RESIDUAL.filter((r) => r.test(text)).map((r) => r.why)];

  // Render tokens into descriptive English. This is the string that is embedded.
  let rendered = text;
  for (const [token, phrase] of RENDER) {
    rendered = rendered.split(token).join(phrase);
  }

  return {
    text: rendered,
    tokenized: text,
    categories: [...categories],
    safe: unresolved.length === 0,
    unresolved,
  };
}

/**
 * The single place that decides what a row's embeddable text is.
 *
 * The scrubber is injected so a test can prove the guard is load-bearing: swap
 * in a pass-through and the raw value reaches the output, which is exactly what
 * would be vectorised. Nothing else in the pipeline filters anything.
 *
 * Returns null when the row must not be embedded at all.
 */
export function prepareForEmbedding(
  content: string,
  scrubber: (raw: string) => ScrubResult = scrub,
): { text: string; categories: RedactionCategory[] } | null {
  const result = scrubber(content);
  if (!result.safe) return null;
  return { text: result.text, categories: result.categories };
}

/** Every rule's spans in `text`, each rule run on the raw text independently. */
function redactionSpans(
  text: string,
  rules: ReadonlyArray<Rule> = RULES,
): Array<{ category: RedactionCategory; value: string }> {
  const found: Array<{ category: RedactionCategory; value: string }> = [];
  for (const rule of rules) {
    for (const [start, end] of spansOf(rule, text)) {
      const value = text.slice(start, end).trim();
      if (value) found.push({ category: rule.category, value });
    }
  }
  return found;
}

/**
 * Locate sensitive values WITHOUT redacting them.
 *
 * Deliberately driven by the SAME `RULES` array the scrubber redacts with, so
 * "what counts as an allergen" cannot drift between the thing that hides a
 * value and the thing that reads it back. Two regex lists would eventually
 * disagree, and the direction of that disagreement is a leak.
 *
 * This is the exact-match side of the design. Retrieval may find a record
 * fuzzily; the value returned here is lifted verbatim from `content`, which is
 * never embedded and never paraphrased.
 *
 * Only the exact categories: a name or an address is something to hide, never
 * a fact the gate states back.
 */
export function findSensitiveSpans(text: string): Array<{ category: ScrubCategory; value: string }> {
  return redactionSpans(text, EXACT_RULES).filter(
    (s): s is { category: ScrubCategory; value: string } => isExactCategory(s.category),
  );
}

/**
 * Every span the scrubber would redact, names and addresses included, from
 * the same rules. For tools that redact text leaving the system (a transcript
 * committed to git), where a name must go just as an allergen must.
 */
export function findRedactionSpans(text: string): Array<{ category: RedactionCategory; value: string }> {
  return redactionSpans(text);
}
