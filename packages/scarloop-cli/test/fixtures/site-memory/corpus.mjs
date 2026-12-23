// fixture generator: recorded-shape snapshots of ONE support-desk site, made from a seeded data set, so the page
// reader can be run over many visits of the same pages with changing content.
//
// Two data sets ('A' and 'B') share every structural word (Save, Cancel, Status, the column headers, Priority options)
// and differ in every record value. Every record value is a CANARY: a string built from syllables that start with
// 'Za' (set A) or 'Zb' (set B), so the two sets are disjoint and a canary can be searched for verbatim in any file.
//
// Snapshot shape = the runner's tree (`RUN:337-413`): { url, title, root } where root is
//   { role, name (computed accessible name), children[], attrs?, value?, checked?, selected? }.
// The window root carries the title as its name, as the runner's tree does.
//
// Corpus contents: names, emails, phones, slugs, titles, people in selects, map-keyed JSON, pivot headers, a one-row
// list, a customer twice in one list, the same company on two detail pages, an assignee chip on 5 of 6 tickets
// (missing on detail visit 1), a tenant tag on every record of A and absent in B, a Priority column plus a Priority
// select, a pivot table with month headers. Each path page is visited first under one value and then under a second
// one, with a changing row set, so set A and set B must keep the same clear facts and no handle, tenant, user or
// record number may be readable anywhere. Each value is visited 6 times.

export const SITE = 'desk.example';
export const ORIGIN = 'https://desk.example';
export const PRIORITIES = Object.freeze(['Low', 'Medium', 'High', 'Urgent']);
export const STATUSES = Object.freeze(['Open', 'Pending', 'Solved']);
export const LIST_HEADERS = Object.freeze(['ID', 'Subject', 'Status', 'Priority', 'Assignee', 'Customer', 'Tenant']);
export const SORT_OPTIONS = Object.freeze(['Newest', 'Oldest']);
export const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December']);
/** Detail visit index on which the assignee chip is missing (5 of 6 tickets carry it). */
export const CHIP_MISSING_ON = 1;
export const LIST_ROWS = 12;
export const TICKETS = 30;

/** One tree node. `extra` may hold attrs, value, checked, selected. */
export function node(role, name, children = [], extra = {}) {
  return { role, name, children, ...extra };
}

/** Number of nodes in a tree (the root included). */
export function countNodes(n) {
  let c = 1;
  for (const ch of Array.isArray(n?.children) ? n.children : []) c += countNodes(ch);
  return c;
}

/** A snapshot: the window root holds the title as its accessible name. */
export function snapshot(path, title, children, origin = ORIGIN) {
  return { url: origin + path, title, root: node('window', title, children) };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYL = ['vor', 'quel', 'zan', 'thix', 'orv', 'brel', 'kesh', 'yull', 'dra', 'mox', 'wen', 'pyr', 'sul', 'gav', 'jor',
  'fen', 'lux', 'tav', 'rho', 'nim', 'quor', 'vex', 'ild', 'oss'];

/**
 * Builds data set `set` ('A' or 'B') from `seed`. Returns the canary list and visit makers; each maker returns a fresh
 * snapshot (callers may mutate it).
 */
export function makeCorpus(set, seed) {
  if (set !== 'A' && set !== 'B') throw new Error('set must be A or B');
  const r = mulberry32(seed);
  const tag = 'Z' + set.toLowerCase();
  const used = new Set();
  const canaries = [];
  const keep = (s) => { canaries.push(s); return s; };
  const pick = () => SYL[Math.floor(r() * SYL.length)];
  const word = () => {
    for (;;) {
      const w = tag + pick() + pick();
      if (!used.has(w)) { used.add(w); return w; }
    }
  };
  const lower = (s) => s.toLowerCase();

  const people = Array.from({ length: 4 }, () => keep(`${word()} ${word()}`));
  const customers = Array.from({ length: 10 }, () => {
    const name = keep(`${word()} ${word()}`);
    const [f, l] = name.split(' ');
    const email = keep(`${lower(f)}.${lower(l)}@${lower(word())}.example`);
    const phone = keep(`+1 415 555 ${String(1000 + Math.floor(r() * 8999))}`);
    return { name, email, phone };
  });
  const companies = Array.from({ length: 6 }, () => {
    const a = word();
    const b = word();
    return { name: keep(`${a} ${b} Ltd`), slug: keep(`${lower(a)}-${lower(b)}`) };
  });
  const tenantTag = keep(`${word()} Group`); // set A: on every record; set B: never on a record
  const tenantsB = Array.from({ length: 3 }, () => keep(`${word()} Org`));
  const team = keep(`${word()} Desk Team`); // constant in the 2-row Watchers list (rule 3 alone keeps it hashed)
  const linkedOrg = keep(`${word()} Holdings`); // the one-row list
  const supportEmail = keep(`help@${lower(word())}-desk.example`); // constant on every detail page: content class only
  const pivotTeams = Array.from({ length: 3 }, () => keep(`${word()} Squad`));
  const tickets = Array.from({ length: TICKETS }, (_, k) => ({
    id: String(40001 + k + (set === 'B' ? 500 : 0)),
    subject: keep(`${word()} printer jams near ${word()}`),
    status: STATUSES[k % STATUSES.length],
    priority: PRIORITIES[k % PRIORITIES.length],
    assignee: people[k % people.length],
    customer: customers[k % customers.length],
    company: companies[k % 5], // tickets 0 and 5 share a company: the same company on two detail pages
    tenant: set === 'A' ? tenantTag : tenantsB[k % tenantsB.length],
  }));
  const typed = Array.from({ length: 6 }, () => keep(`${word()} typed draft`));
  const notifyValue = keep(`${lower(word())}-notify`);
  const searchTyped = keep(`${word()} lookup`);
  // Made after every older value so the older canaries keep their seeds.
  const handles = Array.from({ length: 2 }, () => keep(`${lower(word())}-${lower(word())}`)); // a person's handle
  const tenants = Array.from({ length: 2 }, () => keep(`${lower(word())}-${lower(word())}`)); // a tenant in the path
  const users = Array.from({ length: 2 }, () => keep(lower(word()))); // a single-word user name
  const orderNos = Array.from({ length: 3 }, (_, k) => keep(`${tag.toUpperCase()}${101 + k}`)); // ZA101
  const invoiceNos = Array.from({ length: 3 }, (_, k) => keep(`INV${tag.toUpperCase()}-0${41 + k}`)); // INVZA-041
  const profileOwners = Array.from({ length: 2 }, () => keep(lower(word())));
  const featureTenants = Array.from({ length: 2 }, () => keep(`${lower(word())}-${lower(word())}`));
  const ariaOf = (company) => keep(`Save ticket for ${company}`);
  const tooltipOf = (person) => keep(`Last edited by ${person}`);

  const option = (name, selected = false) => node('option', name, [], selected ? { selected: true } : {});

  /** List visit i: 12 rows starting at ticket 3*i, so every visit's row set differs. */
  function listVisit(i) {
    const rows = Array.from({ length: LIST_ROWS }, (_, j) => tickets[(i * 3 + j) % TICKETS]);
    const header = node('row', '', LIST_HEADERS.map((h) => node('columnheader', h)));
    const body = rows.map((t) => node('row', '', [
      node('cell', t.id), node('cell', t.subject), node('cell', t.status), node('cell', t.priority),
      node('cell', t.assignee), node('cell', t.customer.name), node('cell', t.tenant),
      node('link', 'View', [], { attrs: { href: `/tickets/${t.id}` } }),
    ]));
    return snapshot('/tickets', 'Tickets | Desk', [
      node('heading', 'Tickets'),
      node('button', 'New ticket', [], { attrs: { testid: 'new-ticket' } }),
      node('combobox', 'Priority', PRIORITIES.map((p) => option(p)), { attrs: { id: 'filter-priority', name: 'priority' } }),
      node('combobox', 'Assignee', people.map((p) => option(p)), { attrs: { id: 'filter-assignee' } }),
      node('combobox', 'Sort by', SORT_OPTIONS.map((s, k) => option(s, k === 0)), { attrs: { id: 'sort' } }),
      node('searchbox', 'Search', [], { attrs: { name: 'q' }, value: searchTyped }),
      node('table', 'Tickets', [header, ...body]),
    ]);
  }

  /** Detail visit i: ticket i. The assignee chip is missing on visit CHIP_MISSING_ON; the tenant tag only in set A. */
  function detailVisit(i) {
    const t = tickets[i];
    const kids = [
      node('heading', t.subject),
      node('text', 'Status'),
      node('text', t.status),
    ];
    if (i !== CHIP_MISSING_ON) kids.push(node('text', t.assignee));
    if (set === 'A') kids.push(node('text', tenantTag));
    kids.push(
      node('text', t.customer.email),
      node('text', t.customer.phone),
      node('text', supportEmail),
      node('link', t.company.name, [], { attrs: { href: `/companies/${t.company.slug}` } }),
      node('list', 'Watchers', [
        node('listitem', '', [node('text', team), node('button', 'Remove')]),
        node('listitem', '', [node('text', team), node('button', 'Remove')]),
      ]),
      node('list', 'Linked', [node('listitem', '', [node('text', linkedOrg)])]),
      node('button', 'Save', [], { attrs: { testid: 'save', ariaLabel: ariaOf(t.company.name), title: tooltipOf(t.assignee) } }),
      node('button', 'Cancel', [], { attrs: { id: 'cancel' } }),
    );
    return snapshot(`/tickets/${t.id}`, `Tickets - ${t.company.name}`, kids);
  }

  function companyVisit(i) {
    const c = companies[i];
    return snapshot(`/companies/${c.slug}`, `${c.name} · Companies`, [
      node('heading', c.name),
      node('text', 'Industry'),
      node('button', 'Edit', [], { attrs: { testid: 'edit-company' } }),
    ]);
  }

  function settingsVisit() {
    return snapshot('/settings', 'Settings | Desk', [
      node('heading', 'Settings'),
      node('form', 'Profile', [
        node('textbox', 'Display name', [], { attrs: { id: 'display-name', name: 'display_name' }, value: people[0] }),
        node('checkbox', 'Email alerts', [], { attrs: { name: 'alerts' }, checked: true }),
        node('button', 'Save', [], { attrs: { testid: 'settings-save' } }),
      ]),
    ]);
  }

  function formVisit(i) {
    return snapshot('/tickets/new', 'New ticket | Desk', [
      node('heading', 'New ticket'),
      node('form', 'New ticket', [
        node('textbox', 'Subject', [], { attrs: { id: 'subject', name: 'subject', required: true }, value: typed[i % typed.length] }),
        node('textbox', 'Customer email', [], { attrs: { type: 'email', name: 'email' }, value: customers[i % customers.length].email }),
        node('combobox', 'Priority', PRIORITIES.map((p) => option(p, p === 'Urgent')), { attrs: { name: 'priority' }, value: 'Urgent' }),
        node('combobox', 'Assignee', people.map((p, k) => option(p, k === 0)), { attrs: { name: 'assignee' }, value: people[0] }),
        node('checkbox', 'Notify customer', [], { attrs: { for: 'notify' }, checked: true, value: notifyValue }),
        node('radio', 'Public', [], { attrs: { name: 'visibility' }, checked: true }),
        node('radio', 'Internal', [], { attrs: { name: 'visibility' } }),
        node('button', 'Create', [], { attrs: { testid: 'create' } }),
      ]),
    ]);
  }

  /** Pivot table: headers are 'Team' plus 3 months that shift by one each visit; rows keyed by team names. */
  function pivotVisit(i) {
    const months = [0, 1, 2].map((k) => MONTHS[(i + k) % 12]);
    const header = node('row', '', ['Team', ...months].map((h) => node('columnheader', h)));
    const rows = pivotTeams.map((tm, k) => node('row', '', [
      node('cell', tm), ...months.map((_, m) => node('cell', String(3 + ((i + k + m) % 7)))),
    ]));
    return snapshot(`/reports/${50001 + i}`, 'Reports | Desk', [
      node('heading', 'Load by month'),
      node('table', 'Load', [header, ...rows]),
    ]);
  }

  /** Three data rows that change with i, so every visit of a path page is a new instance (its row set). */
  const rowsTable = (title, i) => node('table', title, [
    node('row', '', [node('columnheader', 'Subject')]),
    ...[0, 1, 2].map((k) => node('row', '', [node('cell', tickets[(i * 3 + k + 7) % TICKETS].subject)])),
  ]);
  /** Visit 0 under the first value, every later visit under the second one. */
  const firstThenSecond = (values, i) => values[i === 0 ? 0 : 1];
  /** Visits 0-4 under the first record number, then one new number per visit. */
  const recordNo = (values, i) => values[i < 5 ? 0 : Math.min(i - 4, values.length - 1)];

  /** A person's handle as the FIRST path segment. */
  function profileVisit(i) {
    return snapshot(`/${firstThenSecond(handles, i)}`, 'Profile | Desk', [
      node('heading', 'Profile'), node('button', 'Follow'), rowsTable('Posts', i),
    ]);
  }
  /** A handle as a later segment. */
  function activityVisit(i) {
    return snapshot(`/users/${firstThenSecond(handles, i)}/activity`, 'Activity | Desk', [
      node('heading', 'Activity'), node('button', 'Refresh'), rowsTable('Events', i),
    ]);
  }
  /** A tenant in the path (first segment). */
  function tenantVisit(i) {
    return snapshot(`/${firstThenSecond(tenants, i)}/tickets`, 'Queue | Desk', [
      node('heading', 'Queue'), node('button', 'Export'), rowsTable('Queue', i),
    ]);
  }
  /** A single-word user name (no hyphen) as a later segment. */
  function inboxVisit(i) {
    return snapshot(`/u/${firstThenSecond(users, i)}/inbox`, 'Inbox | Desk', [
      node('heading', 'Inbox'), node('button', 'Compose'), rowsTable('Messages', i),
    ]);
  }
  /** A short record number (3 digits) in the path. */
  function orderItemsVisit(i) {
    return snapshot(`/orders/${recordNo(orderNos, i)}/items`, 'Order items | Desk', [
      node('heading', 'Order items'), node('button', 'Add item'), rowsTable('Items', i),
    ]);
  }
  /** A record number with a prefix and a hyphen in the path. */
  function invoiceLinesVisit(i) {
    return snapshot(`/invoices/${recordNo(invoiceNos, i)}/lines`, 'Invoice lines | Desk', [
      node('heading', 'Invoice lines'), node('button', 'Add line'), rowsTable('Lines', i),
    ]);
  }

  /**
   * Visits 0-5 are the person's OWN profile (it has an "Edit profile" button), visits 6-11 another person's (no such
   * button). The page differs by one named node, so a key built from the page's roles would never see the two handles
   * as two values at one position.
   */
  function ownProfileVisit(i) {
    const own = i < 6;
    return snapshot(`/users/${profileOwners[own ? 0 : 1]}`, 'Profile | Desk', [
      node('heading', 'Profile'),
      ...(own ? [node('button', 'Edit profile')] : []),
      node('button', 'Message'),
      rowsTable('Posts', i),
    ]);
  }
  /** Visits 0-5 under one tenant, visits 6-11 under a tenant that has one more feature on (a "Billing" link). */
  function tenantFeatureVisit(i) {
    const second = i >= 6;
    return snapshot(`/${featureTenants[second ? 1 : 0]}/projects`, 'Projects | Desk', [
      node('heading', 'Projects'),
      node('button', 'New project'),
      ...(second ? [node('link', 'Billing')] : []),
      rowsTable('Projects', i),
    ]);
  }

  /** Two parsed responses of the SAME call: fixed keys plus a map keyed by people's names (key set differs). */
  function jsonPair() {
    const mk = (a, b, n) => ({
      data: { items: [{ id: Number(tickets[n].id), subject: tickets[n].subject }], total: 12 + n },
      byAssignee: { [people[a]]: { open: 2 + n }, [people[b]]: { open: 1 } },
    });
    return [mk(0, 1, 0), mk(2, 3, 1)];
  }

  return {
    set, site: SITE, origin: ORIGIN, canaries, people, customers, companies, tenantTag, tenantsB, team, linkedOrg,
    supportEmail, pivotTeams, tickets, typed, notifyValue, searchTyped, handles, tenants, users, orderNos, invoiceNos,
    profileOwners, featureTenants,
    listVisit, detailVisit, companyVisit, settingsVisit, formVisit, pivotVisit, jsonPair,
    profileVisit, activityVisit, tenantVisit, inboxVisit, orderItemsVisit, invoiceLinesVisit,
    ownProfileVisit, tenantFeatureVisit,
  };
}
