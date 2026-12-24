// What an outside agent's run (/agent claude, /agent auto) shows in a live session: what it is doing right now, one row for
// each thing it did, its words as whole lines, and a refusal in plain words. No rule names, no protocol names.
//
// The rows say what the AGENT reports (session/update). Scarloop does not read these back, so nothing here says "checked";
// a file the agent hands to Scarloop to write comes as a step of Scarloop's own tool and is told by look.mjs stepRows.
import { nodeRows, noteRows, stepRows, whyRows } from './look.mjs';
import { fmtSecs, safe } from './ui.mjs';

/** After this long with nothing new from the agent, the live row says so. */
export const QUIET_AFTER_MS = 30_000;
const flat = (t) => safe(String(t ?? '')).replace(/\s+/g, ' ').trim();
// [now, done, to]: "reading a.js", "read a.js", "read a.js" (for a refusal: "wanted to read a.js").
const KINDS = Object.freeze({
  read: ['reading', 'read', 'read'], search: ['searching', 'searched', 'search'], fetch: ['fetching', 'fetched', 'fetch'],
  edit: ['editing', 'edited', 'edit'], delete: ['deleting', 'deleted', 'delete'], move: ['moving', 'moved', 'move'],
  execute: ['running', 'ran', 'run'], think: ['thinking', 'thought', 'think'], other: ['using', 'used', 'use'],
});
const kindOf = (k) => KINDS[Object.hasOwn(KINDS, k) ? k : 'other'];
/** A tool call's title as what it is about: no leading verb said twice, and paths inside the project shown from its root. */
export function aboutOf(kind, title, folder = null) {
  let t = String(title ?? '');
  if (folder) t = t.split(folder + '/').join('');
  t = flat(t);
  if (kind === 'execute') return t.replace(/^`([\s\S]*)`$/, '$1');
  const cut = t.replace(/^(read|write|edit|search|searched|fetch|find|grep|glob|list|delete|move|web ?fetch|web ?search)(\s+|$)/i, '');
  return cut || t;
}

/** Why a row of the permission table said no, and what to press. `row` and `kind` come with the refused step. */
export function refusalWords({ row = null, kind = 'other', asked = false, reason = null, runMode = 'auto' }) {
  if (asked) return ['nobody answered in 5 minutes', null];
  const askMode = runMode === 'auto' ? 'to be asked instead: press shift+tab for "ask before changes", then send the task again' : null;
  if (row === 'auto_builder_edit_host_run') return ['your computer runs or obeys that file by itself, so in full auto it is never changed', askMode];
  if (row === 'edit_outside_run') return ['it is outside this project folder', askMode];
  if (row === 'auto_rest') return [kind === 'execute' ? 'in full auto a command needs your yes, and nobody could be asked here' : 'in full auto an outside agent may read, edit files in this folder, and run a command you say yes to, nothing else', askMode];
  return [row === null && reason ? flat(reason).slice(0, 300) : 'it is not allowed in this mode', row === null ? null : askMode];
}

/** The question for one step the agent asks about: { words (every line), title (one line), cut }. */
export function outsideQuestion(label, e, folder = null) {
  const kind = Object.hasOwn(KINDS, e.kind) ? e.kind : 'other';
  if (kind === 'execute') {
    const command = String(e.command ?? e.title ?? '');
    return { words: label + ' wants to run this command. Allow it once?\n' + command.split('\n').map((l) => '  ' + l).join('\n')
      + (e.commandCut ? '\n  … and more that does not fit here' : '') + '\nIt runs on your computer itself, not in Scarloop\'s locked box.', title: 'run ' + flat(command), cut: e.commandCut === true };
  }
  const about = aboutOf(kind, e.title, folder);
  return { words: label + ' wants to ' + kindOf(kind)[2] + ' ' + about + '. Allow it once?', title: kindOf(kind)[2] + ' ' + about, cut: String(e.title ?? '').length >= 2000 };
}

/**
 * One run on screen. `put(rows)` prints rows, `say(line)` prints one line of the agent's own words, `live(fn)` gets the
 * function that makes the live rows' words. Returns { show, waiting, end }.
 */
export function createOutsideView({ label, folder = null, look, put, say, live, clock, runMode = () => 'auto', headed = false }) {
  const began = clock();
  let heard = began;             // the last time anything came from the agent
  let doing = 'is starting';
  let since = began;
  let text = '';                 // the line it is writing, until it ends
  let blank = true;              // no empty rows before its first words, and never two together
  let said = false;
  const refusals = [];           // every refusal, for /details
  let refused = null;            // the last refusal, for a run that then ends with no word
  let asking = 0;
  let no = false;                // the person just said no: the refusal that follows is theirs, already on screen
  const open = new Map();        // tool call id -> { kind, about }
  const denied = new Set();      // the ids of refused calls
  const now = (words) => { if (words !== doing) { doing = words; since = clock(); } };
  const settle = () => { const last = [...open.values()].at(-1); now(last ? 'is ' + kindOf(last.kind)[0] + (last.about ? ' ' + last.about : '') : 'is working'); };
  const line = (l) => { if (l.trim() === '') { if (blank) return; blank = true; } else { blank = false; said = true; } say(l); };
  const flush = () => { if (text.trim()) line(text); text = ''; };
  const words = () => {
    const t = clock();
    const quiet = asking === 0 && t - heard >= QUIET_AFTER_MS;
    return [label + ' ' + doing, fmtSecs(t - since), fmtSecs(t - began) + ' so far · esc stops it'
      + (quiet ? ' · quiet for ' + fmtSecs(t - heard) + (open.size ? '' : ': thinking, or at its usage limit') : '')];
  };
  live(words);
  const show = {
    started: (e) => { heard = clock(); if (!headed) put(noteRows('│', label + (e.model ? ' · ' + safe(e.model) : '') + ' has your task', look())); now('is reading your task'); },
    text: (t) => {
      heard = clock();
      text += t;
      const parts = text.split('\n');
      text = parts.pop();
      for (const l of parts) line(l);
      now('is writing');
    },
    thought: () => { heard = clock(); if (!open.size) now('is thinking'); },
    tool: (e) => {
      heard = clock();
      const id = e.id || 'none';
      if (denied.has(id)) return;
      const was = open.get(id) ?? { kind: 'other', about: '' };
      const kind = e.toolKind ?? was.kind;
      const c = { kind, about: e.title ? aboutOf(kind, e.title, folder).slice(0, 400) : was.about };
      const known = open.has(id);
      if (e.status === 'completed' || e.status === 'failed') {
        if (!known && !e.title) return;
        open.delete(id);
        flush();
        if (c.kind !== 'think') put(e.status === 'failed' ? nodeRows('✗', 'failed', kindOf(c.kind)[2] + ' ' + c.about, [], look()) : nodeRows('├', kindOf(c.kind)[1], c.about || 'something', [], look()));
        settle();
      } else { open.set(id, c); settle(); }
    },
    step: (e) => {
      heard = clock();
      if (!String(e.tool).startsWith('acp.')) { flush(); put(stepRows(e, null, look())); settle(); return; }
      if (e.state !== 'DENIED') return; // allowed: the agent says itself when it is done
      flush();
      const kind = e.kind ?? String(e.tool).slice(4);
      const mine = no && e.asked === true;
      no = false;
      const [because, press] = mine ? ['you said no', null] : refusalWords({ row: e.row ?? null, kind, asked: e.asked === true, reason: e.reason, runMode: runMode() });
      const what = kindOf(kind)[2] + ' ' + aboutOf(kind, e.what ?? '', folder);
      refused = { because, press };
      refusals.push({ what, because });
      if (e.toolCallId) { open.delete(e.toolCallId); denied.add(e.toolCallId); } // its own end is not told a second time
      if (!mine) put([...nodeRows('✗', 'refused', what, [], look()), ...whyRows(because, look()), ...(press ? whyRows(press, look()) : [])]);
      now('goes on without it');
    },
  };
  return {
    show,
    /** Around a question to the person: the agent waits for it, so its silence is not counted. */
    async waiting(fn) { flush(); asking += 1; now('waits for your answer'); try { const yes = await fn(); no = yes === false; return yes; } finally { asking -= 1; heard = clock(); settle(); } },
    /** The end of the run: what was still being written; whether the agent said anything; the last refusal. */
    end() { flush(); return { said, refused, refusals }; },
    words,
  };
}
