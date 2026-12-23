// Executable skills (src/skills.mjs) as governed tools, skill__<name>, offered per run by a ToolSource on the SAME
// ToolGateway as every other local tool, so each call is decided by the ZEN tables and lands as a signed audit line.
//
// The risk class comes only from the owner's review (`scarloop skills trust <name> read|write`, bound to a fingerprint
// of the skill file and every file its `run` names). Nothing in a skill file loosens it.
//   - not reviewed, or changed since its review: `high_risk`. The gate holds every high_risk call for a person's
//     approval and the local harness runs in full auto with no approval store, so the call is refused (beforeApproval
//     says why first). The local_skills table refuses it too.
//   - reviewed as read: `read`, run with NO write access to the project (the sandbox denies it); a run that still
//     changed a file is a failure.
//   - reviewed as write: `committing_write`, governed by local_skills; confirmed only by the runner's observed exit
//     (like shell.run): the exit code and output are the evidence, digested into the proof.
// At call time the gate re-reads the skill and its program files and asks the trust file again (policyFacts): a skill
// edited after this run listed it, or whose review was removed, is refused by the table (SKILL_UNREVIEWED). The
// handler checks once more and runs the program exactly as reviewed, through the Rust sandbox only (no network, 60 s).
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';
import { ALLOW_REST, POLICY_OUTPUTS, buildDecisionTableJdm } from '../../../libs/agent-runtime/src/policy/fixtures.js';
import type { ToolDefinition } from '../../../libs/agent-runtime/src/types.js';
import { MAX_OUTPUT_CHARS, ProjectBoundaryError, programOnPath, runSkillInRunner, type RootSource, type RunnerSource } from './coding-tools.js';

export const LOCAL_SKILLS_TABLE = 'local_skills';
export const SKILL_TOOL_PREFIX = 'skill__';
export const MAX_OFFERED_SKILLS = 10;
const MAX_DESCRIPTION = 900;

export type SkillClass = 'read' | 'write' | null;

export interface SkillSpec {
  name: string;
  /** skill__<name> (src/skills.mjs skillToolName). */
  toolName: string;
  scope: 'project' | 'user';
  description: string;
  body: string;
  /** The program and its fixed arguments as written in the skill. */
  run: string[];
  /** The owner's reviewed class for the skill exactly as listed, or null. */
  reviewed: SkillClass;
  /** Folders outside the project the program may read (the person's own skills folder). */
  readDirs: string[];
}

export interface SkillsSource {
  /** The executable skills of the run in progress (set by the harness per run). */
  list: () => readonly SkillSpec[];
  /** The skill as it is on disk now: its reviewed class now and its argv (file arguments absolute), or class null. */
  recheck: (s: SkillSpec) => { class: SkillClass; exec: string[] | null };
}

export function riskOfSkill(reviewed: SkillClass): 'read' | 'committing_write' | 'high_risk' {
  return reviewed === 'read' ? 'read' : reviewed === 'write' ? 'committing_write' : 'high_risk';
}

/**
 * Every skill__ call meets this table (the engine evaluates every installed table on every call; its rows name
 * skill__ tools only, everything else reaches allow_rest). `skillReviewed` is the gate's fact, read at call time.
 */
export const LOCAL_SKILLS_JDM = buildDecisionTableJdm({
  name: LOCAL_SKILLS_TABLE,
  inputs: [
    { id: 'i1', name: 'Tool', field: 'toolName' },
    { id: 'i2', name: 'Reviewed now', field: 'skillReviewed' },
    { id: 'i3', name: 'Unused', field: 'unused' },
  ],
  outputs: [...POLICY_OUTPUTS],
  rules: [
    { _id: 'reviewed_skill', i1: 'startsWith($, "skill__")', i2: 'true', i3: '', o1: 'true', o2: '""', o3: '""' },
    { _id: 'unreviewed_skill', i1: 'startsWith($, "skill__")', i2: '', i3: '', o1: 'false', o2: '"SKILL_UNREVIEWED"',
      o3: '"this skill has no review for what it is now (unreviewed, or its file or program changed): scarloop skills trust <name> read|write"' },
    ALLOW_REST,
  ],
});
export const localSkillsTable = () => ({ name: LOCAL_SKILLS_TABLE, jdm: LOCAL_SKILLS_JDM, version: 1 });

const SCOPED = { workspaceId: z.string().optional(), workspace_id: z.string().optional() };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const clean = (s: string) => String(s ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');

export function skillDefinition(s: SkillSpec, src: SkillsSource, getRoot: RootSource, getRunner: RunnerSource | undefined): ToolDefinition<any> {
  const risk = riskOfSkill(s.reviewed);
  const trust = `scarloop skills trust ${s.name} read|write`;
  const note = s.reviewed === null ? ` (not reviewed for what it is now: refused in full auto until the owner runs "${trust}")` : '';
  const from = s.scope === 'project' ? 'the project' : 'the person\'s skills folder';
  // The current class, from the trust file and the files as they are now; matches the listed class or it is refused.
  const reviewedNow = () => {
    const now = src.recheck(s);
    return now.class !== null && now.class === s.reviewed ? now : null;
  };
  return {
    name: s.toolName,
    description: clean(`[skill ${s.name} from ${from}] ${s.description} Runs: ${s.run.join(' ')} (fixed; takes no arguments), in the sandbox `
      + `with no network and a 60 s limit${s.reviewed === 'read' ? ', changing no file' : ''}. ${s.body}`).slice(0, MAX_DESCRIPTION) + note,
    argsSchema: z.object(SCOPED).strict() as unknown as ToolDefinition['argsSchema'],
    vendor: 'skill:' + s.scope,
    riskClass: risk,
    reversibility: risk === 'read' ? 'reversible' : 'terminal',
    ...(risk === 'read' ? {} : { governedBy: LOCAL_SKILLS_TABLE }),
    // A throw here denies the call (POLICY_FACTS_UNAVAILABLE): a skill that cannot be re-read is not run.
    policyFacts: async () => ({ skillReviewed: reviewedNow() !== null }),
    ...(risk === 'high_risk' ? {
      beforeApproval: async () => {
        throw new Error(`SKILL_UNREVIEWED: ${s.toolName} has no review for what it is now, so it is refused in full auto; the owner can review it with: ${trust}`);
      },
    } : {}),
    timeoutMs: 65_000,
    handler: async () => {
      const root = getRoot();
      if (!root) throw new ProjectBoundaryError('NO_PROJECT', 'a skill runs inside a project folder');
      const real = realpathSync(root);
      const now = reviewedNow();
      if (!now?.exec) throw new ProjectBoundaryError('COMMAND_REFUSED', `SKILL_UNREVIEWED: ${s.name} changed since its review; nothing ran`);
      const binary = getRunner?.() ?? null;
      if (!binary) throw new ProjectBoundaryError('COMMAND_REFUSED', 'no sandbox runner on this computer, so no skill runs (build crates/scarloop-sandbox)');
      const program = now.exec[0].includes('/') ? now.exec[0] : programOnPath(now.exec[0]);
      if (!program) throw new ProjectBoundaryError('COMMAND_REFUSED', `${now.exec[0]} is not installed on this computer`);
      const readOnly = s.reviewed === 'read';
      const { r, changes, touched, protectedHit } = await runSkillInRunner(binary, real, [program, ...now.exec.slice(1)], { readOnly, extraRead: s.readDirs });
      if (r.error) throw new ProjectBoundaryError('COMMAND_REFUSED', `the sandbox did not run it: ${r.error.code}`);
      if (protectedHit) throw new ProjectBoundaryError('PROTECTED_PATH', `the skill changed a protected file (${protectedHit}); not counted as done`);
      if (readOnly && touched.length) throw new ProjectBoundaryError('COMMAND_REFUSED', `${s.name} is reviewed as a read but changed ${touched[0]}; not counted as done`);
      const output = (r.stdout + (r.stderr ? (r.stdout ? '\n' : '') + r.stderr : '')).slice(0, MAX_OUTPUT_CHARS);
      const observed = r.exit_code !== null && !r.timed_out;
      return {
        ran: true, skill: s.name, run: s.run, exitCode: r.exit_code, timedOut: r.timed_out, output, filesChanged: changes, sandbox: r.sandbox,
        // A write is confirmed only by what the runner observed: its exit code with its output, digested.
        ...(!readOnly && observed ? { verification: { status: 'confirmed', proof: 'sha256:' + sha(`exit:${r.exit_code}\n${output}`) } } : {}),
      };
    },
  } as ToolDefinition<any>;
}

/** The per-run source of executable skills (the gateway asks it at the start of every run). */
export function skillToolSource(src: SkillsSource, getRoot: RootSource, getRunner: RunnerSource | undefined) {
  return {
    name: 'skills',
    prefix: SKILL_TOOL_PREFIX,
    list: async () => src.list().slice(0, MAX_OFFERED_SKILLS).map((s) => skillDefinition(s, src, getRoot, getRunner)),
  };
}
