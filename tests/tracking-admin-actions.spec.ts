import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { RECIPIENT_LABEL_MAX, recipientLabel } from '../lib/recipient-label';
import { ADMIN, LOCAL, expect, expectNoSevereViolations, test } from './helpers';

/**
 * The locks on the admin surface, each tested apart from the sign-in box.
 *
 * proxy.ts asks for the admin password on every /admin page and /api/admin
 * address. That one lock is not relied on alone:
 *
 * - A button that runs on the server (a Server Action) checks the password
 *   again itself, and that the press came from our own admin page
 *   (lib/admin-auth.ts `requireAdmin`), as its very first step. A signed-in
 *   staff browser sends its password along with any request to our site, also
 *   one a page on somebody else's site made it send, and this version of Next
 *   lets such a request through when it says it comes from nowhere
 *   ("Origin: null"). A button without the check can be pressed that way: the
 *   two that add and remove who gets the booking alerts once could.
 * - A data route under /api/admin asks for the password again itself, so it
 *   still does not answer a stranger if the proxy's list of addresses changes.
 * - No admin screen may be shown inside a frame on another site.
 *
 * The first two are read off the source, file by file, so a button or a route
 * added later is held to the same rule without anyone remembering this test.
 * Then the buttons are asked directly, the way another site would ask them.
 *
 * Last, two details that belong to no other file: how long the name next to an
 * alert address may be, and what the admin home says about its Orders column.
 *
 * Run with: npm run build && npm run test:tracking
 */

const ROOT = path.join(__dirname, '..');

/** Every source file under one folder of the project, as "app/admin/page.tsx". */
function sourceFiles(folder: string): string[] {
  return readdirSync(path.join(ROOT, folder), { recursive: true, encoding: 'utf8' })
    .map((file) => `${folder}/${file.split(path.sep).join('/')}`)
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('.d.ts'));
}

const parse = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** The words at the top of a file or a function that are instructions, not code: 'use server', 'use client'. */
function directives(statements: ts.NodeArray<ts.Statement>): string[] {
  const found: string[] = [];
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    found.push(statement.expression.text);
  }
  return found;
}

/** True when the file takes `name` from `from`, under its own name. */
function imports(source: ts.SourceFile, name: string, from: string): boolean {
  return source.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === from &&
      !statement.importClause?.isTypeOnly &&
      statement.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.some((element) => element.name.text === name && !element.propertyName && !element.isTypeOnly)
  );
}

const isExported = (node: ts.Node) =>
  ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
const isFunctionLike = (node: ts.Node | undefined): node is FunctionLike =>
  !!node && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node));

/** One button that runs on the server, and how its code begins. */
interface Action {
  file: string;
  name: string;
  /** Its first step is `await requireAdmin();`, the one from lib/admin-auth.ts. */
  guarded: boolean;
  /** The first step as written, for the message when it is not the check. */
  begins: string;
}

/**
 * Every Server Action in one file. There are two ways to write one:
 * - 'use server' at the top of a file makes every function the file exports one;
 * - 'use server' at the top of a function makes that function one.
 */
function actionsIn(file: string, text: string): Action[] {
  const source = parse(file, text);
  const hasCheck = imports(source, 'requireAdmin', '@/lib/admin-auth');
  const found: Action[] = [];

  const add = (name: string, fn: ts.Node | undefined) => {
    if (!isFunctionLike(fn) || !fn.body || !ts.isBlock(fn.body)) {
      // Exported from another file, or not written as a function with a body: nothing here to read.
      found.push({ file, name, guarded: false, begins: fn ? fn.getText(source).slice(0, 80) : 'code that is not in this file' });
      return;
    }
    const steps = fn.body.statements;
    const first = steps[directives(steps).length];
    const isCheck =
      !!first &&
      ts.isExpressionStatement(first) &&
      ts.isAwaitExpression(first.expression) &&
      ts.isCallExpression(first.expression.expression) &&
      ts.isIdentifier(first.expression.expression.expression) &&
      first.expression.expression.expression.text === 'requireAdmin' &&
      first.expression.expression.arguments.length === 0;
    found.push({ file, name, guarded: hasCheck && isCheck, begins: first ? first.getText(source).slice(0, 80) : 'nothing' });
  };

  if (directives(source.statements).includes('use server')) {
    // What each name declared at the top of the file stands for.
    const declared = new Map<string, ts.Node | undefined>();
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name) declared.set(statement.name.text, statement);
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) declared.set(declaration.name.text, declaration.initializer);
        }
      }
    }
    for (const statement of source.statements) {
      if (ts.isFunctionDeclaration(statement) && isExported(statement)) add(statement.name?.text ?? 'default', statement);
      if (ts.isVariableStatement(statement) && isExported(statement)) {
        for (const declaration of statement.declarationList.declarations) add(declaration.name.getText(source), declaration.initializer);
      }
      // export default something;
      if (ts.isExportAssignment(statement)) {
        add('default', ts.isIdentifier(statement.expression) ? declared.get(statement.expression.text) : statement.expression);
      }
      // export { a, b as c };  export { a } from './elsewhere';  export * from './elsewhere';
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
        const names = statement.exportClause && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : undefined;
        if (!names || statement.moduleSpecifier) add(statement.getText(source).slice(0, 60), undefined);
        else for (const element of names) if (!element.isTypeOnly) add(element.name.text, declared.get((element.propertyName ?? element.name).text));
      }
    }
  }

  // 'use server' at the top of a function, wherever the function is written.
  const visit = (node: ts.Node) => {
    if (isFunctionLike(node) && node.body && ts.isBlock(node.body) && directives(node.body.statements).includes('use server')) {
      const parent = node.parent;
      const name = node.name?.getText(source) ?? (parent && ts.isVariableDeclaration(parent) ? parent.name.getText(source) : 'a function with no name');
      add(name, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Every Server Action of the site. Only files that hold the words 'use server' are read. */
function allActions(): Action[] {
  return ['app', 'components', 'lib']
    .flatMap(sourceFiles)
    .map((file) => ({ file, text: readFileSync(path.join(ROOT, file), 'utf8') }))
    .filter(({ text }) => /(['"])use server\1/.test(text))
    .flatMap(({ file, text }) => actionsIn(file, text));
}

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
const AUTHORIZATION = basic(ADMIN.username, ADMIN.password);

// ── The buttons, read off the source ────────────────────────────────────────

test.describe('every button that runs on the server', () => {
  test('checks the admin password itself, before anything else', () => {
    const actions = allActions();
    // Both ways of writing one are found: a file of them, and one written inside a page.
    expect(actions.map((a) => `${a.file}: ${a.name}`)).toEqual(
      expect.arrayContaining([
        'app/admin/marketing/bookings/actions.ts: saveOutcome',
        'app/admin/marketing/links/actions.ts: createLinkAction',
        'app/admin/marketing/links/actions.ts: archiveLinkAction',
        'app/admin/marketing/links/actions.ts: restoreLinkAction',
        'app/admin/marketing/links/actions.ts: changeLinkPageAction',
        'app/admin/marketing/spend/actions.ts: importSpendAction',
        'app/admin/notifications/page.tsx: addRecipient',
        'app/admin/notifications/page.tsx: removeRecipient',
      ])
    );
    // A new button belongs on this list by being written, with no change here.
    // To pass, its first line is:  await requireAdmin();  (import it from '@/lib/admin-auth').
    const open = actions.filter((a) => !a.guarded).map((a) => `${a.file}: ${a.name} begins with ${a.begins}`);
    expect(open).toEqual([]);
  });

  test('the reading itself: what counts as the check being first, and what does not', () => {
    const begin = (name: string, guarded: boolean) => expect.objectContaining({ name, guarded });
    const withImport = `import { requireAdmin } from '@/lib/admin-auth';\n`;

    // A file of buttons: every function it exports, however it is written.
    const fileOfThem = `'use server';\n${withImport}
      export async function good(form: FormData) { await requireAdmin(); return form; }
      export async function late(form: FormData) { const slug = form.get('slug'); await requireAdmin(); return slug; }
      export async function notAwaited() { requireAdmin(); }
      export async function tried() { try { await requireAdmin(); } catch {} }
      export async function ifOnly(form: FormData) { if (form.get('x')) await requireAdmin(); }
      export async function otherCheck() { await requireAdminSoon(); }
      export async function withWord() { await requireAdmin('please'); }
      export async function empty() {}
      export const arrow = async () => { await requireAdmin(); };
      export const arrowLate = async (form: FormData) => { form.get('x'); await requireAdmin(); };
      export const short = async () => requireAdmin();
      async function helper(form: FormData) { return form.get('slug'); }
      async function named() { await requireAdmin(); }
      async function namedOpen() { return 1; }
      export { named, namedOpen as renamed };
      export { elsewhere } from './elsewhere';
      export default async function () { return 2; }
    `;
    const read = actionsIn('app/made-up/actions.ts', fileOfThem);
    expect(read).toEqual([
      begin('good', true),
      begin('late', false),
      begin('notAwaited', false),
      begin('tried', false),
      begin('ifOnly', false),
      begin('otherCheck', false),
      begin('withWord', false),
      begin('empty', false),
      begin('arrow', true),
      begin('arrowLate', false),
      begin('short', false),
      begin('named', true),
      begin('renamed', false),
      begin("export { elsewhere } from './elsewhere';", false),
      begin('default', false),
    ]);
    // A helper the file keeps to itself is not a button, so it is not on the list at all.
    expect(read.map((a) => a.name)).not.toContain('helper');

    // A button written inside a page, as the alert recipients' two are.
    const insideAPage = `${withImport}
      async function add(form: FormData) { 'use server'; await requireAdmin(); return form; }
      async function remove(form: FormData) { 'use server'; const id = Number(form.get('id')); return id; }
      export default function Page() {
        const inline = async () => { 'use server'; await requireAdmin(); };
        async function plain() { return 1; }
        return <form action={async (form: FormData) => { 'use server'; form.get('x'); }}><button formAction={inline}>Go</button>{String(plain)}</form>;
      }
    `;
    expect(actionsIn('app/made-up/page.tsx', insideAPage)).toEqual([begin('add', true), begin('remove', false), begin('inline', true), begin('a function with no name', false)]);

    // The check must be ours: the same words from anywhere else do not count.
    const lookAlike = `'use server';\nimport { requireAdmin } from './my-own-check';\nexport async function save() { await requireAdmin(); }`;
    expect(actionsIn('app/made-up/actions.ts', lookAlike)).toEqual([begin('save', false)]);
    const homeMade = `'use server';\nasync function requireAdmin() {}\nexport async function save() { await requireAdmin(); }`;
    expect(actionsIn('app/made-up/actions.ts', homeMade)).toEqual([begin('save', false)]);
    const typeOnly = `'use server';\nimport type { requireAdmin } from '@/lib/admin-auth';\nexport async function save() { await requireAdmin(); }`;
    expect(actionsIn('app/made-up/actions.ts', typeOnly)).toEqual([begin('save', false)]);

    // The two buttons as they were before they checked: both are caught.
    const asItWas = `
      async function addRecipient(formData: FormData) {
        'use server';
        const email = formData.get('email')?.toString().trim().toLowerCase() ?? '';
        return email;
      }
      async function removeRecipient(formData: FormData) {
        'use server';
        const id = Number(formData.get('id'));
        return id;
      }
    `;
    expect(actionsIn('app/admin/notifications/page.tsx', asItWas)).toEqual([begin('addRecipient', false), begin('removeRecipient', false)]);
  });
});

// ── The data routes, read off the source ────────────────────────────────────

/** One answering function of a data route (GET, POST...), and whether it begins by asking for the password. */
function routeHandlers(file: string, text: string): Array<{ file: string; method: string; asksFirst: boolean }> {
  const source = parse(file, text);
  const hasCheck = imports(source, 'isAdminAuthorized', '@/lib/admin-auth');
  const handlers: Array<{ file: string; method: string; asksFirst: boolean }> = [];
  for (const statement of source.statements) {
    if (!ts.isFunctionDeclaration(statement) || !isExported(statement) || !statement.name || !statement.body) continue;
    if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(statement.name.text)) continue;
    const first = statement.body.statements[0];
    // if (!isAdminAuthorized(<the request>.headers.get('authorization'))) { return ... 401 ... }
    const asksFirst =
      hasCheck &&
      !!first &&
      ts.isIfStatement(first) &&
      /^!isAdminAuthorized\(\w+\.headers\.get\('authorization'\)\)$/.test(first.expression.getText(source)) &&
      /^\{\s*return new (Next)?Response\([^;]*\bstatus: 401\b[^;]*\);\s*\}$/.test(first.thenStatement.getText(source)) &&
      !first.elseStatement;
    handlers.push({ file, method: statement.name.text, asksFirst });
  }
  return handlers;
}

test.describe('every data route under /api/admin', () => {
  test('asks for the admin password itself, as its first step', () => {
    const handlers = sourceFiles('app/api/admin')
      .filter((file) => /\/route\.tsx?$/.test(file))
      .flatMap((file) => routeHandlers(file, readFileSync(path.join(ROOT, file), 'utf8')));
    expect(handlers).toEqual(
      expect.arrayContaining([
        // Every customer's name, email, phone and address, in plain words.
        { file: 'app/api/admin/export/route.ts', method: 'GET', asksFirst: true },
        { file: 'app/api/admin/marketing/qr/route.ts', method: 'GET', asksFirst: true },
        { file: 'app/api/admin/marketing/offline-conversions/route.ts', method: 'GET', asksFirst: true },
      ])
    );
    expect(handlers.filter((h) => !h.asksFirst).map((h) => `${h.file}: ${h.method}`)).toEqual([]);
    // And every route file there has something that answers: none was missed for being written another way.
    const files = sourceFiles('app/api/admin').filter((file) => /\/route\.tsx?$/.test(file));
    expect(files.filter((file) => !handlers.some((h) => h.file === file))).toEqual([]);
  });

  test('the reading itself: the check has to be the first step, and has to turn the stranger away', () => {
    const withImport = `import { isAdminAuthorized } from '@/lib/admin-auth';\n`;
    const answer = `return new NextResponse('Authentication required.', { status: 401, headers: { 'Cache-Control': 'no-store' } });`;
    const good = `${withImport}export async function GET(req: NextRequest) { if (!isAdminAuthorized(req.headers.get('authorization'))) { ${answer} } return data(); }`;
    const late = `${withImport}export async function GET(req: NextRequest) { const type = req.nextUrl.searchParams.get('type'); if (!isAdminAuthorized(req.headers.get('authorization'))) { ${answer} } return data(type); }`;
    const logsOnly = `${withImport}export async function GET(req: NextRequest) { if (!isAdminAuthorized(req.headers.get('authorization'))) { console.warn('stranger'); } return data(); }`;
    const none = `export async function GET(req: NextRequest) { return data(req); }\nexport async function POST(req: NextRequest) { return data(req); }`;
    const notOurs = `import { isAdminAuthorized } from './my-own-check';\nexport async function GET(req: NextRequest) { if (!isAdminAuthorized(req.headers.get('authorization'))) { ${answer} } return data(); }`;
    const read = (text: string) => routeHandlers('app/api/admin/made-up/route.ts', text).map((h) => `${h.method} ${h.asksFirst}`);
    expect(read(good)).toEqual(['GET true']);
    expect(read(late)).toEqual(['GET false']);
    expect(read(logsOnly)).toEqual(['GET false']);
    expect(read(none)).toEqual(['GET false', 'POST false']);
    expect(read(notOurs)).toEqual(['GET false']);
  });

  test('answers nobody without the password, and the right password still gets the file', async ({ request }) => {
    for (const address of ['/api/admin/export?type=orders', '/api/admin/export?type=reservations', '/api/admin/marketing/qr?slug=winter-sale']) {
      const stranger = await request.get(LOCAL + address, { maxRedirects: 0 });
      expect(stranger.status(), address).toBe(401);
      const wrong = await request.get(LOCAL + address, { maxRedirects: 0, headers: { authorization: basic(ADMIN.username, 'not-the-password') } });
      expect(wrong.status(), address).toBe(401);
    }
    // With it: the route's own check lets the real thing through.
    const qr = await request.get(`${LOCAL}/api/admin/marketing/qr?slug=winter-sale`, { headers: { authorization: AUTHORIZATION } });
    expect(qr.status()).toBe(200);
    expect(await qr.text()).toContain('<svg');
    const unknown = await request.get(`${LOCAL}/api/admin/export?type=nothing`, { headers: { authorization: AUTHORIZATION } });
    expect(unknown.status()).toBe(400);
  });
});

// ── The buttons, asked directly ─────────────────────────────────────────────

/** One Server Action as the build lists it: its id, its name, the file it is written in and the page it sits on. */
interface BuiltAction {
  id: string;
  /** Its own name when a file of them exports it. One written inside a page gets a name from Next. */
  name: string;
  file: string;
  page: string;
}

/** Every Server Action of the built site, from the list Next keeps of them (made by `npm run build`). */
function builtActions(): BuiltAction[] {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, '.next/server/server-reference-manifest.json'), 'utf8')) as {
    node: Record<string, { filename?: string; exportedName?: string; workers?: Record<string, unknown> }>;
  };
  return Object.entries(manifest.node).map(([id, entry]) => ({
    id,
    name: entry.exportedName ?? '',
    file: entry.filename ?? '',
    // "app/admin/notifications/page" is the page at /admin/notifications.
    page: `/${Object.keys(entry.workers ?? {})[0] ?? ''}`.replace(/^\/app\//, '/').replace(/\/page$/, ''),
  }));
}

/**
 * The fields of every form that has one of these buttons, so one press does for
 * all of them. None of it can change anything here: the address is not an
 * address and there is no recipient 0, and the other buttons save on the live
 * site only.
 */
const FIELDS: Array<[string, string]> = [
  // The alert list.
  ['email', 'not-an-email'],
  ['label', 'x'],
  ['id', '0'],
  // Links and QR.
  ['slug', 'winter-sale'],
  ['path', '/faq'],
  ['source', 'print_ad'],
  ['medium', 'direct_mail'],
  ['campaign', 'spring'],
  // Bookings.
  ['booking', '1'],
  ['outcome', 'showed'],
  // Ad spend.
  ['csv', 'not a spend file'],
];

/**
 * A press of one button, sent the way the page's own code sends it: the
 * button's id in a header, then the form's fields, and last the part named "0"
 * that says what the button is handed.
 *
 * That last part has to be last. The server hands the button its form as soon
 * as "0" arrives, with the fields it has by then, so fields sent after it are
 * lost and the button sees an empty form. That is why the body is put together
 * as a FormData: a plain object would move the number-like name "0" to the
 * front.
 *
 * The form is handed over twice, as the first thing and as the second ("$K1"
 * and "$K2"). Most buttons take it first. The ones that show their answer in
 * their own form get what they said last time first, and the form second.
 */
function press(action: BuiltAction, headers: Record<string, string>) {
  const body = new FormData();
  for (const place of ['1', '2']) for (const [name, value] of FIELDS) body.append(`${place}_${name}`, value);
  body.append('0', '["$K1","$K2"]');
  return {
    maxRedirects: 0,
    headers: { 'next-action': action.id, accept: 'text/x-component', ...headers },
    multipart: body,
  };
}

/** The ways a page on another site can make a signed-in staff browser send a press. */
const FROM_ELSEWHERE: Array<[string, Record<string, string>]> = [
  // A form inside a sandboxed frame: the browser says the press comes from nowhere.
  ['Origin: null', { origin: 'null' }],
  ['no Origin at all', {}],
  ['another site', { origin: 'http://evil.example' }],
  ['another site that also claims to be the one asked', { origin: 'http://evil.example', 'x-forwarded-host': 'evil.example' }],
];

test.describe('the buttons, asked directly', () => {
  test('the build lists every button, on an admin page', () => {
    const built = builtActions();
    expect(built.length).toBeGreaterThanOrEqual(8);
    for (const action of built) {
      expect(action.id, action.file).toMatch(/^[0-9a-f]{42}$/);
      expect(action.page, action.file).toMatch(/^\/admin(\/|$)/);
    }
    // The same files the reading of the source found, so neither list is missing one.
    expect([...new Set(built.map((a) => a.file))].sort()).toEqual([...new Set(allActions().map((a) => a.file))].sort());
  });

  test('a press from our own admin page runs every one of them, with the form it was sent', async ({ request }) => {
    // What each button answers when it has read the fields above. Handed an
    // empty form, every one of them would say something else. So this also shows
    // that the presses refused further down are refused for where they came
    // from, and not because the press itself was no good. (The two buttons of
    // the alert list are pressed for real in the next test.)
    const expected: Record<string, string> = {
      // Read, understood, and not saved: this is not the live site.
      createLinkAction: '"status":"not_live"',
      archiveLinkAction: '/admin/marketing/links?done=not_live',
      restoreLinkAction: '/admin/marketing/links?done=not_live',
      changeLinkPageAction: '/admin/marketing/links?done=not_live',
      saveOutcome: '/admin/marketing/bookings?status=not_live&row=1#booking-1',
      // There was text in the box, and it is not a spend file.
      importSpendAction: '"status":"no_heading"',
    };
    const built = builtActions().filter((a) => a.file !== 'app/admin/notifications/page.tsx');
    // A new button is given its answer here, so it is pressed for real as well.
    expect(built.map((a) => a.name).sort()).toEqual(Object.keys(expected).sort());

    for (const button of built) {
      const res = await request.post(LOCAL + button.page, press(button, { authorization: AUTHORIZATION, origin: LOCAL }));
      const answer = expected[button.name];
      if (answer.startsWith('/')) {
        expect(res.status(), button.name).toBe(303);
        expect((res.headers()['x-action-redirect'] ?? '').split(';')[0], button.name).toBe(answer);
      } else {
        expect(res.status(), button.name).toBe(200);
        expect(await res.text(), button.name).toContain(answer);
      }
    }
  });

  test('the alert list: our own admin page can add and remove, and the same press from anywhere else does nothing', async ({ request }) => {
    const buttons = builtActions().filter((a) => a.file === 'app/admin/notifications/page.tsx');
    expect(buttons).toHaveLength(2);

    // From our own page, with the password: both buttons run. ("Add" turns down
    // an address that is not one, and "remove" has no recipient 0 to remove, so
    // neither needs a database to answer.)
    const ran: string[] = [];
    for (const button of buttons) {
      const res = await request.post(LOCAL + button.page, press(button, { authorization: AUTHORIZATION, origin: LOCAL }));
      expect(res.status()).toBe(303);
      ran.push((res.headers()['x-action-redirect'] ?? '').split(';')[0]);
    }
    expect(ran.sort()).toEqual(['/admin/notifications?error=email', '/admin/notifications?ok=removed']);

    // The same press with the same password, as another site would make a staff browser send it.
    for (const button of buttons) {
      for (const [how, headers] of FROM_ELSEWHERE) {
        const res = await request.post(LOCAL + button.page, press(button, { authorization: AUTHORIZATION, ...headers }));
        expect(res.status(), how).toBeGreaterThanOrEqual(400);
        expect(res.headers()['x-action-redirect'], how).toBeUndefined();
        expect(res.headers()['location'], how).toBeUndefined();
      }
      // And without the password the proxy never lets it reach the button at all.
      const stranger = await request.post(LOCAL + button.page, press(button, { origin: LOCAL }));
      expect(stranger.status()).toBe(401);
    }
  });

  test('no button of any admin page runs for a press from anywhere else', async ({ request }) => {
    const refused: string[] = [];
    const built = builtActions();
    for (const button of built) {
      for (const [how, headers] of FROM_ELSEWHERE) {
        const res = await request.post(LOCAL + button.page, press(button, { authorization: AUTHORIZATION, ...headers }));
        // A button that ran would answer 200, or 303 with the page to show next.
        const ranAnyway = res.status() < 400 || res.headers()['x-action-redirect'] !== undefined;
        if (ranAnyway) refused.push(`${button.file} on ${button.page}, ${how}: answered ${res.status()}`);
      }
    }
    expect(refused).toEqual([]);
    expect(built.map((b) => b.file)).toContain('app/admin/marketing/links/actions.ts');
  });
});

// ── Frames ──────────────────────────────────────────────────────────────────

test.describe('framing', () => {
  const SELF_ONLY = "frame-ancestors 'self'";

  test('no admin screen may be shown inside a frame on another site', async ({ request }) => {
    for (const screen of [
      '/admin',
      '/admin/marketing',
      '/admin/marketing/bookings',
      '/admin/marketing/links',
      '/admin/marketing/links?demo=1',
      '/admin/marketing/spend',
      '/admin/marketing/health',
      '/admin/emails',
      '/admin/notifications',
    ]) {
      const res = await request.get(LOCAL + screen, { headers: { authorization: AUTHORIZATION }, maxRedirects: 0 });
      expect(res.headers()['content-security-policy'], screen).toBe(SELF_ONLY);
    }
    // The page that had the rule before keeps it.
    expect((await request.get(`${LOCAL}/privacy-choices`)).headers()['content-security-policy']).toBe(SELF_ONLY);
  });
});

// ── The name next to an alert address ───────────────────────────────────────

test('the label of an alert recipient is saved on one line, and never longer than the form allows', () => {
  expect(recipientLabel('Front desk')).toBe('Front desk');
  expect(recipientLabel('  Front \r\n desk\t ')).toBe('Front desk');
  // Nothing written, or not text at all: no label.
  for (const nothing of ['', '   ', '\n', null, undefined, 7, new File(['x'], 'label.txt')]) expect(recipientLabel(nothing)).toBeNull();

  expect(RECIPIENT_LABEL_MAX).toBe(100);
  expect(recipientLabel('x'.repeat(100))).toBe('x'.repeat(100));
  expect(recipientLabel('x'.repeat(5_000_000))).toBe('x'.repeat(100));
  // The cut leaves no space at the end, and never half a picture character.
  expect(recipientLabel(`${'x'.repeat(99)} and more`)).toBe('x'.repeat(99));
  expect(recipientLabel(`${'x'.repeat(99)}\u{1F6CF}\u{1F6CF}`)).toBe(`${'x'.repeat(99)}\u{1F6CF}`);

  // And the page saves that, not what was posted.
  const page = readFileSync(path.join(ROOT, 'app/admin/notifications/page.tsx'), 'utf8');
  expect(page).toContain("const label = recipientLabel(formData.get('label'));");
  expect(page).toContain('maxLength={RECIPIENT_LABEL_MAX}');
});

// ── The admin home ──────────────────────────────────────────────────────────

test.describe('the admin home', () => {
  test.use({ httpCredentials: ADMIN });

  test('the Orders heading says what it counts, and no paragraph explains the table', async ({ page }) => {
    await page.goto('/admin');
    const steps = page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Step counts (events, not visitors)' }) });
    // One caption line under the heading, as before the upgrade, and no second paragraph.
    await expect(steps.locator('p')).toHaveText(['Last 30 days, by where the visitor came from. Sales are after refunds, tax included.']);
    await expect(page.getByText(/Steps leave out staff/)).toHaveCount(0);
    await expect(page.getByText(/more orders than checkouts/)).toHaveCount(0);

    // The fact itself is kept, on the heading it is about.
    const table = page.getByRole('region', { name: 'Step counts table' });
    const orders = table.getByRole('columnheader', { name: 'Orders', exact: true });
    await expect(orders).toHaveAttribute('title', 'Every order, staff and opted-out shoppers included');
    // The dotted line under the word shows there is something to read there.
    expect(await orders.locator('span').evaluate((el) => getComputedStyle(el).textDecorationStyle)).toBe('dotted');
    // Only that heading: the other columns count what their names say.
    await expect(table.locator('th[title]')).toHaveCount(1);
    await expectNoSevereViolations(page, 'Admin · Busby');
  });
});
