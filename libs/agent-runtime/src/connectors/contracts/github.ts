import { buildDecisionTableJdm } from '../../policy/fixtures.js';
import { z } from 'zod';
import { defineConnectorContract, type ConnectorToolContract, type ReadBackCheck } from '../contract.js';
import type { DryRunSpec } from '../dry-run.js';

/**
 * GitHub contract.
 *
 * The business's own GitHub, through GitHub's remote MCP server, signed in
 * with Scarloop's GitHub App as the OAuth client. v1 allows five tools: three
 * reads, opening an issue and opening a pull request.
 *
 * Nothing that writes code or refs is offered (`GITHUB_CODE_WRITE_TOOLS`).
 * Code reaches GitHub only through the P7.4 delivery broker, which binds the
 * change to its approval, secret-scans every decoded file, checks the tree
 * GitHub built and uses a one-repository token; a second path would skip all
 * of that. A pull request is opened only from a branch already in the same
 * repository. Comments are not offered yet: the server has no tool that reads
 * one comment back, and finding it in a paginated list races other comments.
 *
 * Tool names, arguments and answers checked against github/github-mcp-server
 * (README.md, pkg/github issues.go, pullrequests.go, minimal_types.go,
 * consolidated_*_types.go) on 2026-10-07.
 */

/** Tools of GitHub's default toolsets that write code or refs, or create or delete repositories. Never offered. */
export const GITHUB_CODE_WRITE_TOOLS: readonly string[] = Object.freeze([
  'push_files',
  'create_or_update_file',
  'delete_file',
  'create_branch',
  'merge_pull_request',
  'update_pull_request',
  'update_pull_request_branch',
  'fork_repository',
  'create_repository',
  'delete_repository',
]);

/** Caps over 24 hours: per repository, and for the whole workspace. */
export const GITHUB_DEFAULT_LIMITS = Object.freeze({ issuesPerRepoPerDay: 10, issuesPerDay: 30, pullsPerRepoPerDay: 5, pullsPerDay: 15 });
export type GitHubLimits = typeof GITHUB_DEFAULT_LIMITS;

const MAX_NUMBER = 2_147_483_647;
// github.com only: owner (1-39), repository (1-100), issue or pull request number.
const GITHUB_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/(issues|pull)\/([1-9][0-9]{0,9})$/;


/**
 * The id of an issue or pull request, `<owner>/<repo>#<n>` in lowercase, from
 * GitHub's own link to it (`html_url`, else `url`). Null for anything else:
 * another host, the other kind, a malformed link.
 */
export function githubRef(value: Record<string, unknown>, kind: 'issues' | 'pull'): string | null {
  const link = typeof value.html_url === 'string' ? value.html_url : typeof value.url === 'string' ? value.url : null;
  const m = link ? GITHUB_URL.exec(link) : null;
  if (!m || m[3] !== kind) return null;
  const n = Number(m[4]);
  if (!Number.isSafeInteger(n) || n > MAX_NUMBER) return null;
  return `${m[1].toLowerCase()}/${m[2].toLowerCase()}#${n}`;
}

/** Which repository a call counts against. Neither part given: one shared bucket, so leaving them out cannot dodge the cap. */
export function githubRepoKey(args: Record<string, unknown>): string | null {
  const part = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim().toLowerCase() : null);
  const owner = part(args.owner);
  const repo = part(args.repo);
  return owner && repo ? `${owner}/${repo}` : null;
}

/** GitHub's own link to an issue or pull request, on github.com only. */
const issueLink = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,9}$/;
const pullLink = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,9}$/;
/** The number in GitHub's link; a link `githubRef` refuses (another host or kind, a number past 2^31 - 1) throws, so the read-back is unknown. */
function numberInLink(link: string, kind: 'issues' | 'pull'): number {
  const ref = githubRef({ html_url: link }, kind);
  if (ref === null) throw new Error('not a GitHub link of this kind');
  return Number(ref.slice(ref.lastIndexOf('#') + 1));
}

const BOUND_REPO = 'the record is read in the asked repository, and must name itself by the link GitHub returned';
// GH-1 admits only `create`: no other method reaches GitHub, so the value the call carries is the one the rule allowed.
const BOUND_METHOD = 'GH-1 admits only method create; the record read back is the one that create returned (its link)';

/** GitHub's issue as `issue_read get` returns it (structured: `{ method, issue }`). Labels and assignees are names. */
const ISSUE_RECORD = z.object({
  html_url: z.string(),
  title: z.string(),
  body: z.string(),
  state: z.string(),
  labels: z.array(z.string()).optional(),
  assignees: z.array(z.string()).optional(),
});

/**
 * Lane I's issue read-back on lane K's kernel. The issue is read back in the repository the call asked for, by the
 * number in GitHub's link, and must name itself by that same link, so an issue that landed in another repository is
 * never confirmed. Title and body exact, labels and assignees as exact sets (GitHub replaces the whole set; a dropped
 * or an extra name differs; not asked = the read holds none), still open.
 */
const ISSUE_CHECK: ReadBackCheck = {
  // Structured answers wrap the issue ({ method, issue }); the text answer is the bare issue. Both are read.
  created: { id: 'url', pattern: issueLink, envelope: 'issue', idAs: 'lower-trim' },
  read: {
    tool: 'issue_read',
    mode: 'per-record',
    args: ([link], args) => ({ method: 'get', owner: args.owner, repo: args.repo, issue_number: numberInLink(link, 'issues') }),
    idPath: 'html_url',
    envelope: 'issue',
    schema: ISSUE_RECORD,
  },
  fields: [
    { name: 'method', arg: 'method', boundInRead: BOUND_METHOD },
    { name: 'owner', arg: 'owner', boundInRead: BOUND_REPO },
    { name: 'repo', arg: 'repo', boundInRead: BOUND_REPO },
    { name: 'title', arg: 'title', read: 'title', as: 'exact' },
    { name: 'body', arg: 'body', read: 'body', as: 'exact' },
    { name: 'labels', arg: 'labels', read: 'labels', as: 'set', each: 'exact', askedAbsent: 'absent' },
    { name: 'assignees', arg: 'assignees', read: 'assignees', as: 'set', each: 'exact', askedAbsent: 'absent' },
  ],
  expect: [{ path: 'state', oneOf: ['open'] }],
};

/** The pull request is read back the same way and must show the same head branch, base branch, title and body, still open. */
const PULL_CHECK: ReadBackCheck = {
  created: { id: 'html_url', pattern: pullLink, idAs: 'lower-trim' },
  read: {
    tool: 'pull_request_read',
    mode: 'per-record',
    args: ([link], args) => ({ method: 'get', owner: args.owner, repo: args.repo, pullNumber: numberInLink(link, 'pull') }),
    idPath: 'html_url',
    schema: z.object({
      html_url: z.string(),
      title: z.string(),
      body: z.string(),
      state: z.string(),
      head: z.object({ ref: z.string(), sha: z.string().optional() }),
      base: z.object({ ref: z.string() }),
    }),
  },
  fields: [
    { name: 'owner', arg: 'owner', boundInRead: BOUND_REPO },
    { name: 'repo', arg: 'repo', boundInRead: BOUND_REPO },
    { name: 'title', arg: 'title', read: 'title', as: 'exact' },
    { name: 'head', arg: 'head', read: 'head.ref', as: 'exact' },
    { name: 'base', arg: 'base', read: 'base.ref', as: 'exact' },
    { name: 'body', arg: 'body', read: 'body', as: 'exact' },
  ],
  expect: [{ path: 'state', oneOf: ['open'] }],
  // The proof names the commit the pull request was opened at.
  proofNames: ['head.sha'],
};

// "Blank" covers a missing value, a value that is not text, and whitespace.
// Without `type($)`, the engine reads the number 5 as not blank (checked 2026-10-07).
const BLANK = '$ == null or type($) != "string" or len(trim($)) == 0';

type Cells = Partial<Record<'i2' | 'i3' | 'i4' | 'i5' | 'i6' | 'i7', string>>;

function table(name: string, inputs: { id: string; name: string; field: string }[], denies: [string, Cells, string, string][], okId: string, okMessage: string, limits: Partial<GitHubLimits>) {
  const governed = `"${name}"`;
  const blank: Cells & { i1: string } = { i1: '', ...Object.fromEntries(inputs.slice(1).map((i) => [i.id, ''])) };
  const jdm = buildDecisionTableJdm({
    name,
    inputs,
    outputs: [
      { id: 'o1', name: 'Allowed', field: 'allowed' },
      { id: 'o2', name: 'Code', field: 'code' },
      { id: 'o3', name: 'Message', field: 'message' },
    ],
    rules: [
      ...denies.map(([id, cells, code, message]) => ({
        _id: id, ...blank, i1: governed, ...cells, o1: 'false', o2: `"${code}"`, o3: `"${message} (rule ${id})."`,
      })),
      { _id: okId, ...blank, i1: governed, o1: 'true', o2: '""', o3: `"${okMessage}"` },
      { _id: 'not_governed', ...blank, o1: 'true', o2: '""', o3: '""' },
    ],
  });
  return { name, jdm: { ...jdm, settings: { ...limits } } };
}

/** Opening issues. Rows match the fact `governedBy`, set by the gate, so they apply to GitHub's issue_write only. */
export function githubIssueRules(limits: GitHubLimits = GITHUB_DEFAULT_LIMITS) {
  const { issuesPerRepoPerDay, issuesPerDay } = limits;
  return table(
    'github_issues',
    [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Method', field: 'args.method' },
      { id: 'i3', name: 'Title', field: 'args.title' },
      { id: 'i4', name: 'Body', field: 'args.body' },
      { id: 'i5', name: 'Issues in this repository in 24 h', field: 'windowCountForKey' },
      { id: 'i6', name: 'Issues in 24 h with this one', field: 'windowTotalWithThis' },
    ],
    [
      ['GH-1', { i2: '$ != "create"' }, 'GH_ISSUE_CREATE_ONLY', 'Only new issues can be opened; changing or closing an issue or pull request is not allowed'],
      ['GH-2', { i3: BLANK }, 'GH_TITLE_REQUIRED', 'An issue needs a title'],
      ['GH-3', { i4: BLANK }, 'GH_BODY_REQUIRED', 'An issue needs a body that says what was found'],
      ['GH-4', { i5: '$ == null' }, 'GH_LIMIT_FACTS_MISSING', 'The count of issues in this repository could not be read'],
      ['GH-5', { i6: '$ == null' }, 'GH_LIMIT_FACTS_MISSING', 'The count of issues in the last 24 hours could not be read'],
      ['GH-6', { i5: `>= ${issuesPerRepoPerDay}` }, 'GH_REPO_DAILY_LIMIT', `This repository already has ${issuesPerRepoPerDay} issues opened in the last 24 hours`],
      ['GH-7', { i6: `> ${issuesPerDay}` }, 'GH_DAILY_TOTAL_LIMIT', `This issue would take the last 24 hours above ${issuesPerDay} issues`],
    ],
    'GH-ISSUES-OK',
    'Within the issue rules (GH-1 to GH-7).',
    { issuesPerRepoPerDay, issuesPerDay },
  );
}

/** Opening pull requests from a branch already in the repository. */
export function githubPullRequestRules(limits: GitHubLimits = GITHUB_DEFAULT_LIMITS) {
  const { pullsPerRepoPerDay, pullsPerDay } = limits;
  return table(
    'github_pull_requests',
    [
      { id: 'i1', name: 'Governed by', field: 'governedBy' },
      { id: 'i2', name: 'Head branch', field: 'args.head' },
      { id: 'i3', name: 'Base branch', field: 'args.base' },
      { id: 'i4', name: 'Title', field: 'args.title' },
      { id: 'i5', name: 'Pull requests in this repository in 24 h', field: 'windowCountForKey' },
      { id: 'i6', name: 'Pull requests in 24 h with this one', field: 'windowTotalWithThis' },
    ],
    [
      ['GH-11', { i2: BLANK }, 'GH_HEAD_REQUIRED', 'A pull request needs the branch it comes from'],
      ['GH-12', { i2: 'contains($, ":")' }, 'GH_SAME_REPO_ONLY', 'A pull request must come from a branch in the same repository'],
      ['GH-13', { i3: BLANK }, 'GH_BASE_REQUIRED', 'A pull request needs the branch it goes into'],
      ['GH-14', { i3: '$ == args.head' }, 'GH_HEAD_IS_BASE', 'A pull request cannot go into the branch it comes from'],
      ['GH-15', { i4: BLANK }, 'GH_TITLE_REQUIRED', 'A pull request needs a title'],
      ['GH-16', { i5: '$ == null' }, 'GH_LIMIT_FACTS_MISSING', 'The count of pull requests in this repository could not be read'],
      ['GH-17', { i6: '$ == null' }, 'GH_LIMIT_FACTS_MISSING', 'The count of pull requests in the last 24 hours could not be read'],
      ['GH-18', { i5: `>= ${pullsPerRepoPerDay}` }, 'GH_REPO_DAILY_LIMIT', `This repository already has ${pullsPerRepoPerDay} pull requests opened in the last 24 hours`],
      ['GH-19', { i6: `> ${pullsPerDay}` }, 'GH_DAILY_TOTAL_LIMIT', `This pull request would take the last 24 hours above ${pullsPerDay} pull requests`],
    ],
    'GH-PULLS-OK',
    'Within the pull request rules (GH-11 to GH-19).',
    { pullsPerRepoPerDay, pullsPerDay },
  );
}

export const GITHUB_ISSUE_RULES = githubIssueRules();
export const GITHUB_PULL_REQUEST_RULES = githubPullRequestRules();

const READ: ConnectorToolContract = { riskClass: 'read', reversibility: 'reversible', trust: 'third_party' };
/** Why GitHub's issue_write and create_pull_request carry no caller reference (lane K's kernel needs the reason). */
const GITHUB_NO_REFERENCE =
  'GitHub issues and pull requests take no caller reference; the per-repository daily cap and the read-back of the created number stand in for one.';
const PER_REPO_PER_DAY = { windowHours: 24, keyOf: githubRepoKey, totalOf: () => 1 };

/** The arguments a write sent, as the record it would leave: only the listed fields, absent ones as null. */
const fieldsOf = (args: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.map((f) => [f, args[f] ?? null]));

/**
 * dry runs. Neither reads anything: GitHub's three reads need a file path, an issue number or a pull request number
 * (above), and a new issue or pull request has none before it exists, so no read of this contract can see the target.
 * The plan predicts from the arguments; the execute must carry the same arguments, within the TTL, once.
 */
export const GITHUB_ISSUE_DRY_RUN: DryRunSpec = {
  kind: 'noTargetRead',
  reason: "a new issue has no number before it exists, and this contract's reads need a file path, an issue number or a pull request number, so no read can see the target",
  predict: (args) => ({ ok: true, predicted: { issue: fieldsOf(args, ['method', 'owner', 'repo', 'title', 'body', 'labels', 'assignees']), state: 'open' } }),
};

export const GITHUB_PULL_REQUEST_DRY_RUN: DryRunSpec = {
  kind: 'noTargetRead',
  reason: "a new pull request has no number before it exists, and this contract's reads need a file path, an issue number or a pull request number, so no read can see the target",
  predict: (args) => ({ ok: true, predicted: { pullRequest: fieldsOf(args, ['owner', 'repo', 'title', 'head', 'base', 'body']), state: 'open' } }),
};

export const GITHUB_CONTRACT = defineConnectorContract({
  connectorId: 'github',
  defaultRules: [GITHUB_ISSUE_RULES, GITHUB_PULL_REQUEST_RULES],
  tools: {
    get_file_contents: READ,
    issue_read: READ,
    pull_request_read: READ,
    issue_write: {
      riskClass: 'committing_write',
      // Visible to everyone who can see the repository; it can be closed, not unsent.
      reversibility: 'compensatable',
      governedBy: 'github_issues',
      egressTargets: ['owner', 'repo'],
      // Every argument a call may carry is compared by the read-back (K's
      // kernel); a call with any other (state, issue_number …) is refused
      // before GitHub is reached.
      readBack: ['method', 'owner', 'repo', 'title', 'body', 'labels', 'assignees'],
      noIdempotencyArg: GITHUB_NO_REFERENCE,
      check: ISSUE_CHECK,
      // A publish is planned first; the plan reads nothing (the reason is in the spec).
      dryRun: GITHUB_ISSUE_DRY_RUN,
      limits: PER_REPO_PER_DAY,
      // §14: anyone sees it if the repository is public and no read gives visibility, so the worst case (X13).
      effect: 'publish',
      verbs: ['create'],
    },
    create_pull_request: {
      riskClass: 'committing_write',
      // Opening one merges nothing; it can be closed.
      reversibility: 'compensatable',
      governedBy: 'github_pull_requests',
      egressTargets: ['owner', 'repo'],
      readBack: ['owner', 'repo', 'title', 'head', 'base', 'body'],
      noIdempotencyArg: GITHUB_NO_REFERENCE,
      check: PULL_CHECK,
      // A publish is planned first; the plan reads nothing (the reason is in the spec).
      dryRun: GITHUB_PULL_REQUEST_DRY_RUN,
      limits: PER_REPO_PER_DAY,
      // §14: anyone sees it if the repository is public and no read gives visibility, so the worst case.
      effect: 'publish',
      verbs: ['create'],
    },
  },
});
