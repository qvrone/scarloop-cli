// 2.2: the email picker rule. Pure: typed facts about the person's saved emails and known accounts -> Datalog (which
// email signs in, which fits a new sign-up, which is weak) -> a ranked list in code, each row with its `why`. No
// model, network or files.
import { createHash } from 'node:crypto';
import * as datalog from '../../../libs/agent-runtime/src/logic/datalog.js';

/** Doc 2.1: the public mail providers; their domains are never a company domain. */
export const PUBLIC_MAIL_DOMAINS: readonly string[] = Object.freeze(['gmail.com', 'googlemail.com', 'outlook.com',
  'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'aol.com', 'zoho.com']);
export const EMAIL_KINDS: readonly string[] = Object.freeze(['work', 'personal', 'shared']);
export const SERVICE_OWNERS: readonly string[] = Object.freeze(['company', 'personal']);

export const SIGNUP_OBSERVED = Object.freeze({ email: 1, email_domain: 2, email_kind: 2, has_account: 2, service: 1,
  service_owner: 2, company_domain: 1 });
/** Doc 2.2, exactly. */
export const SIGNUP_PROGRAM = `free_for(E,S)   :- email(E), service(S), not has_account(E,S).
signin_for(E,S) :- email(E), service(S), has_account(E,S).
fits(E,S) :- free_for(E,S), service_owner(S,"company"), email_kind(E,"shared").
fits(E,S) :- free_for(E,S), service_owner(S,"company"), email_kind(E,"work").
fits(E,S) :- free_for(E,S), service_owner(S,"company"), email_domain(E,D), company_domain(D).
fits(E,S) :- free_for(E,S), service_owner(S,"personal"), email_kind(E,"personal").
weak(E,S) :- free_for(E,S), not fits(E,S).
`;
export const SIGNUP_PROGRAM_SHA = createHash('sha256').update(SIGNUP_PROGRAM).digest('hex');

export type PickEmail = { email: string; kind: string };
export type PickAccount = { email: string; service: string };
export type PickInput = { emails?: PickEmail[]; accounts?: PickAccount[]; service: string; owner: string };
/** One ranked row. `action` sign_in: an account exists; sign_up: a new account with this email. */
export type PickRow = { email: string; kind: string; action: 'sign_in' | 'sign_up'; fit: 'sign_in' | 'shared' | 'fits' | 'weak';
  why: string };

const domainOf = (e: string) => e.slice(e.lastIndexOf('@') + 1);

/** The observed facts of doc 2.1 (code-observed or person-confirmed; never model-written). */
export function signupFacts(inp: PickInput): Record<string, datalog.Tuple[]> {
  const emails = Array.isArray(inp.emails) ? inp.emails : [];
  const accounts = Array.isArray(inp.accounts) ? inp.accounts : [];
  const o: Record<string, datalog.Tuple[]> = Object.fromEntries(Object.keys(SIGNUP_OBSERVED).map((k) => [k, []]));
  const company = new Set<string>();
  for (const e of emails) {
    o.email!.push([e.email]);
    o.email_domain!.push([e.email, domainOf(e.email)]);
    o.email_kind!.push([e.email, e.kind]);
    if ((e.kind === 'work' || e.kind === 'shared') && !PUBLIC_MAIL_DOMAINS.includes(domainOf(e.email))) company.add(domainOf(e.email));
  }
  for (const d of company) o.company_domain!.push([d]);
  for (const a of accounts) o.has_account!.push([a.email, a.service]);
  o.service!.push([inp.service]);
  o.service_owner!.push([inp.service, inp.owner]);
  return o;
}

/** The `why` of one row, built from the facts that held for it. */
function whyOf(e: PickEmail, fit: PickRow['fit'], inp: PickInput, companyDomains: Set<string>): string {
  const s = inp.service;
  if (fit === 'sign_in') return `has an account at ${s}: sign in`;
  const none = `no ${s} account yet`;
  const d = domainOf(e.email);
  if (fit === 'weak') {
    return inp.owner === 'company' ? `${e.kind} email for a company account; ${none}`
      : `${e.kind} email for a personal account; ${none}`;
  }
  const held: string[] = [];
  if (inp.owner === 'company') {
    if (e.kind === 'shared' || e.kind === 'work') held.push(`${e.kind} email`);
    if (companyDomains.has(d)) held.push(`${d} is a company domain`);
  } else if (e.kind === 'personal') held.push('personal email for a personal account');
  return `${held.join('; ')}; ${none}`;
}

const RANK: Record<PickRow['fit'], number> = { sign_in: 0, shared: 1, fits: 2, weak: 3 };

export function createSignupChain() {
  const checked = datalog.checkProgram(datalog.parseProgram(SIGNUP_PROGRAM), SIGNUP_OBSERVED, {});
  const chain: any = {
    /** Seam, read per call (a test may replace it). */
    evaluate: (c: datalog.CheckedProgram, ctx: datalog.EvalContext) => datalog.evaluate(c, ctx),
    program: SIGNUP_PROGRAM, sha: SIGNUP_PROGRAM_SHA, clauses: checked.program.clauses.length,
    /**
     * Doc 2.2: evaluate the rule, then rank in code (stable): signin_for, fits with kind shared, other fits, weak;
     * ties in file order. Every derived fact is its own row (an email is never deduplicated here), so a row that
     * should not exist shows. Never throws: a limit or fault is complete:false with no rows.
     */
    pick(inp: PickInput) {
      try {
        const ctx: datalog.EvalContext = { host: {}, observed: signupFacts(inp) };
        const ev = chain.evaluate(checked, ctx);
        if (!ev.complete) return { complete: false, limit: String(ev.limit ?? 'limit'), rows: [] as PickRow[] };
        const emails = Array.isArray(inp.emails) ? inp.emails : [];
        const order = new Map(emails.map((e, i) => [e.email, i]));
        const byEmail = new Map(emails.map((e) => [e.email, e]));
        const companyDomains = new Set((ctx.observed.company_domain ?? []).map((t) => String(t[0])));
        const of = (pred: string) => (ev.db.all(pred) as datalog.Tuple[])
          .filter((t) => t[1] === inp.service).map((t) => String(t[0]));
        const rows: (PickRow & { at: number })[] = [];
        const add = (email: string, fit: PickRow['fit']) => {
          const e = byEmail.get(email);
          if (!e) return;
          rows.push({ email, kind: e.kind, action: fit === 'sign_in' ? 'sign_in' : 'sign_up', fit,
            why: whyOf(e, fit, inp, companyDomains), at: order.get(email)! });
        };
        for (const e of of('signin_for')) add(e, 'sign_in');
        for (const e of of('fits')) add(e, byEmail.get(e)?.kind === 'shared' ? 'shared' : 'fits');
        for (const e of of('weak')) add(e, 'weak');
        rows.sort((a, b) => RANK[a.fit] - RANK[b.fit] || a.at - b.at);
        return { complete: true, rows: rows.map(({ at: _at, ...r }) => r) };
      } catch {
        return { complete: false, fault: true, rows: [] as PickRow[] };
      }
    },
  };
  return chain;
}
