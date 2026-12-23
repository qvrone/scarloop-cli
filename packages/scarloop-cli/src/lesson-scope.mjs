// Which kept lessons a run reads, and how the list is trimmed (swarm decisions 17 and 19, 2026-12-21).
//
// Lessons are keyed by PROJECT. A lesson learned in a project (by /refine or by the failure learner) carries that
//     project's folder (`project`, the real path the harness uses as the run's cwd) and only runs in that same folder
//     read it: a failure in one project must not steer another. A small GLOBAL list is kept by hand: the person marks a
//     lesson global with `/lessons global N` (and `/lessons local N` takes it back); nothing automatic is ever global.
//     A lesson with neither a project nor the global mark was kept before lessons had a project: every run reads it,
//     exactly as before this change (the person removes it with /forget).
// Automatic lessons (origin 'failure', from failure-learner.mjs) have their OWN slot per project. Adding one only
//     ever pushes out an older automatic lesson of the same project; a lesson kept with /refine (or by hand) is never
//     pushed out by an automatic one.
//
// Practice lessons (origin 'practice') are left as they were: they steer practice only (refine.mjs realLessons).

import { formProblem, formText } from './lesson-form.mjs';

/** Kept with /refine, per project (and for the lessons kept before projects): the old list size. */
export const MAX_KEPT_LESSONS = 20;
/** Automatic lessons, per project, in their own slot. */
export const MAX_AUTO_LESSONS = 10;
/** The global list the person keeps by hand. */
export const MAX_GLOBAL_LESSONS = 10;
export const AUTO_ORIGIN = 'failure';
/**
 * Review of #298 (major 3): how many lessons one run is given. The run's prompt takes at most 20 (local-runtime.ts), so
 * the list a run reads is cut HERE, by code, to this size, and the cut is the person's choices first: the global list,
 * then the lessons kept with /refine (this project's, and those kept before lessons had a project), and only then the
 * automatic ones, newest first in each group. Nothing past the cut is silently dropped by the prompt any more.
 */
export const MAX_LESSONS_READ = 20;

const isAuto = (l) => l?.origin === AUTO_ORIGIN;

/**
 * Decision 108: how a lesson is READ. An automatic lesson is only its form: the sentence is written here, by code, whatever
 * text the file holds, and one with no valid form (free text from before, or edited by hand) is left out.
 */
export function asRead(all) {
  return (Array.isArray(all) ? all : []).flatMap((l) => (!isAuto(l) ? [l] : formProblem(l.form) ? [] : [{ ...l, text: formText(l.form) }]));
}

/** The slot a lesson sits in: 'global', 'practice', or '<kept|auto>:<project or empty>'. */
export function lessonSlot(l) {
  if (l?.global === true) return 'global';
  if (l?.origin === 'practice') return 'practice';
  return (isAuto(l) ? 'auto:' : 'kept:') + (typeof l?.project === 'string' ? l.project : '');
}

const slotMax = (slot) => (slot === 'global' ? MAX_GLOBAL_LESSONS : slot.startsWith('auto:') ? MAX_AUTO_LESSONS : MAX_KEPT_LESSONS);

/** Keeps the newest of each slot up to its size; the order of the list is kept. */
export function trimLessons(all) {
  const list = Array.isArray(all) ? all : [];
  const seen = new Map();
  const keep = new Array(list.length).fill(false);
  for (let i = list.length - 1; i >= 0; i--) {
    const slot = lessonSlot(list[i]);
    const n = seen.get(slot) ?? 0;
    if (n < slotMax(slot)) { keep[i] = true; seen.set(slot, n + 1); }
  }
  return list.filter((_, i) => keep[i]);
}

/**
 * Does a run in `project` read lesson l? project: the run's folder (a string) or null (a run with no project).
 * Global and pre-project lessons: every run. A project's lesson: only runs in that same folder.
 */
export function lessonAppliesTo(l, project) {
  if (l?.global === true) return true;
  if (typeof l?.project !== 'string') return true;
  return typeof project === 'string' && l.project === project;
}

const readGroup = (l) => (l?.global === true ? 0 : isAuto(l) ? 2 : 1);

/**
 * The lessons a run in `project` reads (folder string, or null for a run with no project), at most MAX_LESSONS_READ,
 * in the stored order. Chosen by group (global, kept, automatic) and newest first inside a group (review of #298, major 3).
 */
export function lessonsRead(all, project) {
  const list = asRead(all).filter((l) => lessonAppliesTo(l, project));
  const chosen = new Set();
  for (const g of [0, 1, 2]) {
    for (let i = list.length - 1; i >= 0 && chosen.size < MAX_LESSONS_READ; i--) if (readGroup(list[i]) === g) chosen.add(i);
  }
  return list.filter((_, i) => chosen.has(i));
}

/**
 * Review of #298 (major 3): is there room for an automatic lesson in what a run in `project` reads? When the global and
 * kept lessons already fill MAX_LESSONS_READ, a new automatic lesson could never reach a run, so none is learned (no
 * model call is spent on it). Practice lessons never count (they steer practice only).
 */
export function roomForAutoLesson(all, project) {
  const personal = (Array.isArray(all) ? all : []).filter((l) => l?.origin !== 'practice' && !isAuto(l) && lessonAppliesTo(l, project));
  return personal.length < MAX_LESSONS_READ;
}

/**
 * Review of #298 (minor): a practice solve runs in a throw-away folder that is no project of the person's, so it reads the
 * practice lessons plus the lessons every run reads (global, and those kept before lessons had a project), never
 * another project's lessons.
 */
export function practiceLessons(all) {
  return asRead(all).filter((l) => l?.origin === 'practice' || lessonAppliesTo(l, null));
}

/** Marks lesson n (1-based, the /lessons number) global (on) or back to its project (off). {ok, why?}. */
export function setGlobalIn(all, n, on) {
  if (!Number.isInteger(n) || n < 1 || n > all.length) return { ok: false, why: 'no lesson ' + n };
  const l = all[n - 1];
  if (l?.origin === 'practice') return { ok: false, why: 'a practice lesson steers practice only, so it cannot be global' };
  if (on) {
    if (l.global === true) return { ok: false, why: 'lesson ' + n + ' is already global' };
    if (all.filter((x) => x?.global === true).length >= MAX_GLOBAL_LESSONS) return { ok: false, why: `the global list holds at most ${MAX_GLOBAL_LESSONS} lessons: /lessons local N takes one back first` };
    all[n - 1] = { ...l, global: true };
  } else {
    if (l.global !== true) return { ok: false, why: 'lesson ' + n + ' is not global' };
    const { global: _g, ...rest } = l;
    all[n - 1] = rest;
  }
  return { ok: true };
}

/** The short scope words /lessons shows after a lesson. */
export function scopeWords(l) {
  if (isAuto(l) && formProblem(l.form)) return 'automatic, not used: it has no valid form (they used to be free text); /forget removes it';
  if (l?.global === true) return 'global';
  if (typeof l?.project !== 'string') return 'every project (kept before lessons had a project)';
  return (isAuto(l) ? 'automatic, ' : '') + 'project ' + l.project;
}
