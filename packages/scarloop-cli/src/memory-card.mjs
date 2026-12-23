// 2.7: the memory card. Built by code from the pick result and the index counts only, never from note text or the AI's
// words; quoted like the notes, at most 1,200 chars.

export const MAX_CARD_CHARS = 1200;
const MAX_PICKED_CHARS = 420;
/** Why a note was picked, in words, from the derived `how` (direct, link, link2, always). */
export const HOW_WORDS = Object.freeze({
  direct: 'the message is about its topic',
  link: 'it is needed for a topic of the message',
  link2: 'it is needed, through one more topic, for a topic of the message',
  always: 'a preference: used on every message',
});

/** Names joined with '; ' until `max` characters, then "and N more". */
function listUpTo(items, max) {
  let out = '';
  for (const [i, s] of items.entries()) {
    const next = out ? out + '; ' + s : s;
    if (next.length > max) return out + '; and ' + (items.length - i) + ' more';
    out = next;
  }
  return out;
}

/** Topic words cut at a word so the whole card fits. */
function topicsUpTo(topics, max) {
  if (!topics) return 'none';
  if (topics.length <= max) return topics;
  const cut = topics.slice(0, Math.max(0, max - 5));
  return cut.slice(0, Math.max(0, cut.lastIndexOf(','))) + ', ...';
}

/**
 * view: the run's memory view (memory-run.mjs). lessons: how many lessons exist. project: a project run (no
 * note.write offered) or not (note.write offered: a note the agent writes is untagged and never used as memory).
 */
export function memoryCard(view, { topics = '', lessons = 0, project = true } = {}) {
  const n = view.notes;
  const lines = [];
  if (view.picked) {
    const picked = view.used.map((u) => u.name + ' (' + (HOW_WORDS[u.how] ?? u.how) + ')');
    lines.push('> picked for this message: ' + (picked.length ? listUpTo(picked, MAX_PICKED_CHARS) : 'none'));
    if (view.gaps.length) lines.push('> nothing saved about: ' + view.gaps.join(', '));
    lines.push('> not picked: ' + view.skipped + ' notes (other topics). '
      + 'You may read one with note.read if this message needs it; say why.');
  } else {
    lines.push('> not picked (' + view.reason + '). You may read a note with note.read if this message needs it; say why.');
  }
  lines.push(project ? '> you cannot save memory yourself: the person saves with "remember ..." or /remember'
    : '> a note you write yourself is not used as memory: the person saves with "remember ..." or /remember');
  const head = (t) => '[your memory on this computer]\n> ' + n.total + ' notes (topics: ' + t + '), ' + n.edited
    + ' edited (not used), ' + n.untagged + ' untagged; ' + lessons + ' lessons';
  const tail = '\n' + lines.join('\n') + '\n[end of memory]';
  const room = MAX_CARD_CHARS - head('').length - tail.length;
  return head(topicsUpTo(topics, Math.max(4, room))) + tail;
}
