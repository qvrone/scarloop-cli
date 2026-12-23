// `scarloop accounts add|kind|remove|has|list|pick`. add/kind/remove/has edit <scarloop home>/accounts.json; list reads
// it; pick is a dry run of the email picker that changes nothing. Returns {code, stdout, stderr} like every command in
// cli.mjs.
import { AccountsError, KINDS, accountsStore, listingLines, pickLines, pickView } from './signup-accounts.mjs';

export const ACCOUNTS_USAGE = [
  'usage: scarloop accounts <command>',
  '  add <email> --work|--personal|--shared   save an email with its kind',
  '  kind <email> work|personal|shared        change an email\'s kind',
  '  remove <email>                           forget an email and its known accounts',
  '  has <email> <service>                    record that this email has an account at the service',
  '  list                                     the emails, their kinds and known accounts',
  '  pick <service> [--company|--personal]    dry run: the emails ranked for the service, each with why (changes nothing)',
].join('\n');

const KIND_FLAGS = { '--work': 'work', '--personal': 'personal', '--shared': 'shared' };
const OWNER_FLAGS = { '--company': 'company', '--personal': 'personal' };

export async function accountsCommand(args, deps, EXIT) {
  const ok = (lines) => ({ code: EXIT.OK, stdout: lines.join('\n') + '\n', stderr: '' });
  const usage = (why) => ({ code: EXIT.USAGE, stdout: '', stderr: (why ? 'scarloop accounts: ' + why + '\n' : '') + ACCOUNTS_USAGE + '\n' });
  const store = accountsStore(deps.scarloopHome);
  const [sub, a, b, ...rest] = args;
  try {
    if (sub === 'add' && a !== undefined && rest.length === 0) {
      if (b === undefined) return usage('say which kind ' + a + ' is: --work, --personal or --shared');
      const kind = KIND_FLAGS[b];
      if (!kind) return usage('unknown kind ' + JSON.stringify(b));
      const doc = store.addEmail(a, kind);
      const saved = doc.emails.at(-1);
      return ok([`saved ${saved.email} (${saved.kind})`]);
    }
    if (sub === 'kind' && a !== undefined && b !== undefined && rest.length === 0) {
      if (!KINDS.includes(b)) return usage('the kind must be one of ' + KINDS.join(', '));
      store.setKind(a, b);
      return ok([`${a.trim().toLowerCase()} is now ${b}`]);
    }
    if (sub === 'remove' && a !== undefined && b === undefined) {
      store.removeEmail(a);
      return ok([`removed ${a.trim().toLowerCase()} and its known accounts`]);
    }
    if (sub === 'has' && a !== undefined && b !== undefined && rest.length === 0) {
      store.recordAccount(a, b);
      return ok([`recorded: ${a.trim().toLowerCase()} has an account at ${b}`]);
    }
    if (sub === 'list' && a === undefined) return ok(listingLines(store.listing()));
    if (sub === 'pick' && a !== undefined && rest.length === 0) {
      let owner = 'company';
      let shown = 'company (the default; --personal if it is your own account)';
      if (b !== undefined) {
        if (!OWNER_FLAGS[b]) return usage('unknown flag ' + JSON.stringify(b) + ' (--company or --personal)');
        owner = OWNER_FLAGS[b];
        shown = owner;
      }
      const rt = await (deps.loadRuntime ?? (() => import('../dist/runtime.mjs')))();
      if (typeof rt.createSignupChain !== 'function') return { code: EXIT.RUN_NOT_VERIFIED, stdout: '', stderr: 'scarloop accounts: the email rule is not built (run the build)\n' };
      const view = pickView(rt.createSignupChain(), store.load(), a, owner);
      return { code: view.complete ? EXIT.OK : EXIT.RUN_NOT_VERIFIED, stdout: [`account owner: ${shown}`, ...pickLines(view, a)].join('\n') + '\n', stderr: '' };
    }
    return usage(sub === undefined ? '' : 'unknown or incomplete command: ' + JSON.stringify(String(sub).slice(0, 20)));
  } catch (e) {
    if (e instanceof AccountsError) return { code: EXIT.USAGE, stdout: '', stderr: 'scarloop accounts: ' + e.message + '\n' };
    throw e;
  }
}
