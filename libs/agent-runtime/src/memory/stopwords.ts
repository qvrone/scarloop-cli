/**
 * Words that are never memory search terms.
 *
 * Versioned data, not logic: change a list, bump the version, and the
 * distractor recall eval (evals/lanes/K/92c87ee930) is the measure of whether
 * the change helped. Until 2026-11-02 there was no list at all, so 'for',
 * 'the' and 'please' were terms, matched nearly every episode, and recall fell
 * to whatever was most recent.
 *
 * Over-filtering is the risk on the other side: a list entry can drop a short
 * meaningful word. memoryTermsFromPrompt therefore always keeps a token with a
 * digit ('2pm', 'B12') and a two-letter token written with a capital ('XL',
 * 'Jo'), and only words that carry no fact on their own belong here. Time
 * words ('next', 'week', 'tomorrow') and domain words ('appointment',
 * 'booking') are facts for a booking agent and are deliberately absent.
 */

export const STOPWORDS_VERSION = 1;

export type StopwordLanguage = 'en' | 'hinglish' | 'hi' | 'ta';

export const STOPWORDS: Readonly<Record<StopwordLanguage, readonly string[]>> = {
  en: [
    // two letters: dropped by length anyway unless capitalised, so a
    // sentence-initial 'My' or 'It' must be listed to stay out
    'am', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'hi', 'if', 'in', 'is', 'it', 'me', 'my',
    'no', 'of', 'oh', 'ok', 'on', 'or', 'so', 'to', 'up', 'us', 'we',
    'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'yours', 'all', 'any', 'can', 'cannot',
    'had', 'has', 'have', 'her', 'hers', 'his', 'him', 'was', 'were', 'our', 'ours', 'out', 'she',
    'they', 'them', 'their', 'this', 'that', 'these', 'those', 'with', 'from', 'into', 'onto',
    'about', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how', 'would', 'could',
    'should', 'will', 'shall', 'may', 'might', 'must', 'been', 'being', 'also', 'just', 'only', 'very',
    'too', 'than', 'then', 'there', 'here', 'please', 'pls', 'thanks', 'thank', 'hello', 'hey',
    'again', 'some', 'such', 'each', 'other', 'more', 'most', 'much', 'many', 'own', 'same', 'did',
    'does', 'doing', 'done', 'get', 'got', 'its', 'let', 'like', 'want', 'wanted', 'need', 'one',
    'off', 'over', 'okay', 'yes', 'yeah', 'sure', 'tell', 'know', 'via', 'per', 'anything',
    'something', 'thing', 'things', 'way', 'well', 'really', 'still', 'even', 'ever', 'because',
    'while', 'until', 'though', 'whether', 'myself', 'yourself',
    // the tokenizer splits on the apostrophe: "don't" arrives as 'don' and 't'
    'don', 'didn', 'doesn', 'isn', 'aren', 'wasn', 'won', 'ive', 'im',
  ],
  hinglish: [
    'ji', 'ko', 'se', 'ka', 'ki', 'ke', 'na', 'ho', 'hu', 'ye', 'wo',
    'hai', 'hain', 'hoon', 'mera', 'meri', 'mere', 'mujhe', 'mujhko', 'aap', 'aapka', 'aapki',
    'aapke', 'kya', 'kaise', 'kaisa', 'nahi', 'nahin', 'haan', 'aur', 'bhi', 'tha', 'thi', 'kar',
    'karo', 'karna', 'karni', 'karke', 'karein', 'kijiye', 'mein', 'main', 'hum', 'hamara', 'tum',
    'yeh', 'woh', 'kab', 'kahan', 'kyun', 'kuch', 'abhi', 'toh', 'wala', 'wali', 'wale', 'bhai',
    'accha', 'acha', 'theek', 'thik', 'liye', 'lekin', 'par', 'sab', 'bahut', 'zara', 'dijiye',
  ],
  hi: [
    'है', 'हैं', 'हूँ', 'और', 'का', 'की', 'के', 'को', 'में', 'से', 'पर', 'यह', 'वह', 'ये', 'वो',
    'मेरा', 'मेरी', 'मेरे', 'मुझे', 'आप', 'आपका', 'आपकी', 'आपके', 'क्या', 'नहीं', 'हाँ', 'भी',
    'था', 'थी', 'थे', 'कर', 'करना', 'करनी', 'करें', 'कीजिए', 'हम', 'तुम', 'कब', 'कहाँ', 'क्यों',
    'कुछ', 'अभी', 'तो', 'जी', 'लिए', 'एक', 'बहुत', 'कृपया', 'लेकिन', 'सब', 'दीजिए', 'हो',
  ],
  ta: [
    'என்', 'என்ன', 'எனக்கு', 'நான்', 'நீங்கள்', 'உங்கள்', 'உங்களுக்கு', 'அது', 'இது', 'ஒரு',
    'மற்றும்', 'செய்ய', 'வேண்டும்', 'இல்லை', 'ஆம்', 'தயவுசெய்து', 'உள்ளது', 'இருக்கிறது', 'போது',
    'பற்றி', 'அந்த', 'இந்த', 'கூட', 'மட்டும்', 'தான்',
  ],
};

const ALL = new Set<string>(Object.values(STOPWORDS).flat());

/** `token` must already be lower-cased. */
export function isStopword(token: string): boolean {
  return ALL.has(token);
}
