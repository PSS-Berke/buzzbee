import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { headSnippet } from '../lib/head-snippet';

/**
 * Every word the site puts on a Google Analytics event, read from its own code.
 *
 * Google keeps a word out of its reports until the owner registers it as a
 * custom dimension, so tests/tracking-policy.spec.ts holds the owner's checklist
 * to what is found here. Running the code is not enough for that: a word that is
 * sent only now and then, such as `...(order.fulfillment ? { fulfillment } : {})`,
 * is heard only when its condition happens to hold. So the code is read, and
 * both sides of every condition count.
 *
 * The reading starts where an event leaves the site and works backwards, through
 * variables, functions and the callers of those functions, to every place a word
 * is written. Whatever it cannot follow stops the test and says where, so a word
 * is never passed over in silence.
 */

/** The folders that hold the site's code. */
const FOLDERS = ['app', 'components', 'contexts', 'hooks', 'lib'];

/** What the page head's own script is called in the results. It is text the site writes, not a file of its own. */
export const HEAD_SCRIPT = 'head-snippet.js';

/**
 * Functions that hand back the words they are given, word by word, so what goes
 * in is read as well as what they return. lib/events.ts `safe` drops a value
 * that is not a plain label, never adds a word.
 */
const HANDS_BACK = new Set(['safe']);

type Fn = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction;
/** `x.word = ...`: a word put on an object after it was written. */
interface Later {
  word: string;
  value: ts.Expression;
}
type Written = ts.ObjectLiteralExpression | Later;

/** The site's code by its path from the root, and the page head's script as the site writes it. */
export function siteCode(): Record<string, string> {
  const root = path.join(__dirname, '..');
  const code: Record<string, string> = { [HEAD_SCRIPT]: headSnippet() };
  const walk = (folder: string) => {
    for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const file = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(file);
      else if (/\.(tsx?|mjs)$/.test(entry.name)) code[file] = readFileSync(path.join(root, file), 'utf8');
    }
  };
  FOLDERS.forEach(walk);
  return code;
}

function isFn(node: ts.Node | undefined): node is Fn {
  return !!node && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node));
}

function isLater(o: Written): o is Later {
  return 'word' in o;
}

/** The text between quotes, or undefined for anything that is worked out as the code runs. */
function quoted(e: ts.Expression | undefined): string | undefined {
  return e && ts.isStringLiteralLike(e) ? e.text : undefined;
}

/** The name of a word as it is written: `word`, `'word'` or `['word']`. */
function written(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name)) return name.text;
  return quoted(ts.isComputedPropertyName(name) ? name.expression : ts.isStringLiteralLike(name) ? name : undefined);
}

/** `a = b`, and the like of `a ??= b`. */
function assigns(node: ts.Node): node is ts.BinaryExpression {
  if (!ts.isBinaryExpression(node)) return false;
  const sign = node.operatorToken.kind;
  return sign >= ts.SyntaxKind.FirstAssignment && sign <= ts.SyntaxKind.LastAssignment;
}

/** Each word, and the files it is written in. `code` is the text of each file by its path from the site's root. */
export function eventWords(code: Record<string, string>): Map<string, Set<string>> {
  // TypeScript works out what each name refers to, across files. It is given
  // the site's files and nothing else, and is never asked whether they are right.
  const files = new Map(
    Object.entries(code).map(([name, text]) => [`/${name}`, ts.createSourceFile(`/${name}`, text, ts.ScriptTarget.Latest, true)])
  );
  const checker = ts
    .createProgram({
      rootNames: [...files.keys()],
      options: {
        allowJs: true,
        noLib: true,
        types: [],
        target: ts.ScriptTarget.Latest,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.Preserve,
        paths: { '@/*': ['/*'] },
      },
      host: {
        getSourceFile: (name) => files.get(name),
        fileExists: (name) => files.has(name),
        readFile: (name) => files.get(name)?.text,
        writeFile: () => {},
        getDefaultLibFileName: () => '/lib.d.ts',
        getCurrentDirectory: () => '/',
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
      },
    })
    .getTypeChecker();

  const names = new Map<string, ts.Identifier[]>();
  const calls: ts.CallExpression[] = [];
  const lists: ts.ObjectLiteralElementLike[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.set(node.text, [...(names.get(node.text) ?? []), node]);
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isObjectLiteralElementLike(node) && node.name && written(node.name) === 'events') lists.push(node);
    ts.forEachChild(node, collect);
  };
  for (const file of files.values()) collect(file);

  function lost(node: ts.Node, why: string): Error {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const text = node.getText().replace(/\s+/g, ' ').slice(0, 80);
    return new Error(`${file.fileName.slice(1)}:${line}: cannot read an event's words in "${text}": ${why}. Write it out, or teach tests/event-words.ts.`);
  }

  /** Where the thing a name refers to is declared. */
  function meaning(id: ts.Identifier): ts.Declaration | undefined {
    const short = ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id;
    let symbol = short ? checker.getShorthandAssignmentValueSymbol(id.parent) : checker.getSymbolAtLocation(id);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.declarations?.[0];
  }

  /** Every place a declared thing is named, under another name it was imported as too. */
  function uses(declared: ts.NamedDeclaration): ts.Identifier[] {
    const found: ts.Identifier[] = [];
    const known = new Set([(declared.name as ts.Identifier).text]);
    for (const name of known) {
      for (const id of names.get(name) ?? []) {
        if (meaning(id) !== declared) continue;
        found.push(id);
        const renamed = id.parent;
        if ((ts.isImportSpecifier(renamed) || ts.isExportSpecifier(renamed)) && renamed.propertyName === id) known.add(renamed.name.text);
      }
    }
    return found;
  }

  /** What every caller gives a function for one of its parameters. */
  function handedIn(param: ts.ParameterDeclaration): ts.Expression[] {
    const fn = param.parent;
    const declared = isFn(fn) && !ts.isFunctionDeclaration(fn) ? fn.parent : fn;
    const named = (ts.isFunctionDeclaration(declared) || ts.isVariableDeclaration(declared)) && declared.name && ts.isIdentifier(declared.name);
    if (!named || param.dotDotDotToken) throw lost(param, 'its callers cannot be found');
    const at = fn.parameters.indexOf(param);
    const given = param.initializer ? [param.initializer] : [];
    for (const use of uses(declared)) {
      const callee = ts.isPropertyAccessExpression(use.parent) && use.parent.name === use ? use.parent : use;
      const around = callee.parent;
      if (ts.isCallExpression(around) && around.expression === callee) {
        if (around.arguments.slice(0, at + 1).some(ts.isSpreadElement)) throw lost(around, 'its arguments are spread');
        if (around.arguments[at]) given.push(around.arguments[at]);
      } else if (around !== declared && !ts.isImportSpecifier(around) && !ts.isExportSpecifier(around) && !ts.isTypeQueryNode(around)) {
        throw lost(around, 'the function is handed on instead of called');
      }
    }
    return given;
  }

  const looking = new Set<ts.Node>();

  /** What is put on a variable, or in its place, after it is declared: here, or in a function it is handed to. */
  function changes(declared: ts.NamedDeclaration): Written[] {
    if (looking.has(declared)) return [];
    looking.add(declared);
    try {
      return uses(declared).flatMap(changed);
    } finally {
      looking.delete(declared);
    }
  }

  function changed(use: ts.Identifier): Written[] {
    const around = use.parent;
    if (assigns(around) && around.left === use) return objects(around.right);
    // The same object under a second name.
    if (ts.isVariableDeclaration(around) && around.initializer === use && ts.isIdentifier(around.name)) return changes(around);
    if ((ts.isPropertyAccessExpression(around) || ts.isElementAccessExpression(around)) && around.expression === use) {
      const set = around.parent;
      if (!assigns(set) || set.left !== around) return [];
      const word = ts.isPropertyAccessExpression(around) ? around.name.text : quoted(around.argumentExpression);
      if (word) return [{ word, value: set.right }];
      const fn = ts.findAncestor(around, isFn);
      if (fn?.name && HANDS_BACK.has(fn.name.text)) return [];
      throw lost(set, 'the word is worked out as it runs');
    }
    if (ts.isCallExpression(around) && around.expression !== use) {
      if (around.expression.getText() === 'Object.assign') return around.arguments[0] === use ? around.arguments.slice(1).flatMap(objects) : [];
      const taken = functionCalled(around)?.parameters[around.arguments.indexOf(use)];
      return taken && ts.isIdentifier(taken.name) ? changes(taken) : [];
    }
    return [];
  }

  /** The function of the site that a call runs, if it is one. */
  function functionCalled(call: ts.CallExpression): Fn | undefined {
    const called = ts.isIdentifier(call.expression) ? meaning(call.expression) : undefined;
    const fn = called && ts.isVariableDeclaration(called) ? called.initializer : called;
    return isFn(fn) ? fn : undefined;
  }

  /** What a function can hand back, by any way out of it. */
  function returned(fn: Fn): ts.Expression[] {
    if (!fn.body) throw lost(fn, 'it has no body');
    if (!ts.isBlock(fn.body)) return [fn.body];
    const found: ts.Expression[] = [];
    const look = (node: ts.Node): void => {
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      if (!ts.isFunctionLike(node)) ts.forEachChild(node, look);
    };
    ts.forEachChild(fn.body, look);
    return found;
  }

  /** The events handed to the function that posts them. Each is read where its own list is written. */
  function isPassedOn(e: ts.PropertyAccessExpression): boolean {
    const from = ts.isIdentifier(e.expression) ? meaning(e.expression) : undefined;
    return e.name.text === 'params' && !!from && ts.isParameter(from) && /\.events\.map$/.test(calledBy(from)?.getText() ?? '');
  }

  function calledBy(param: ts.ParameterDeclaration): ts.Expression | undefined {
    return ts.isCallExpression(param.parent.parent) ? param.parent.parent.expression : undefined;
  }

  const open = new Set<ts.Node>();

  /** Every object this can turn out to be, whichever way its conditions go. */
  function objects(e: ts.Expression): Written[] {
    // Being read already, further up: `params = { ...params, word }`.
    if (open.has(e)) return [];
    open.add(e);
    try {
      return follow(e);
    } finally {
      open.delete(e);
    }
  }

  function follow(e: ts.Expression): Written[] {
    if (ts.isObjectLiteralExpression(e)) return [e];
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isSatisfiesExpression(e) ||
      ts.isNonNullExpression(e) ||
      ts.isAwaitExpression(e)
    ) {
      return objects(e.expression);
    }
    if (ts.isConditionalExpression(e)) return [...objects(e.whenTrue), ...objects(e.whenFalse)];
    if (ts.isBinaryExpression(e)) {
      const sign = e.operatorToken.kind;
      // The left of "and" is used only when there is nothing there.
      if (sign === ts.SyntaxKind.AmpersandAmpersandToken) return objects(e.right);
      if (sign === ts.SyntaxKind.BarBarToken || sign === ts.SyntaxKind.QuestionQuestionToken) return [...objects(e.left), ...objects(e.right)];
    }
    if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return [];
    if (ts.isIdentifier(e)) return e.text === 'undefined' ? [] : behind(e);
    if (ts.isPropertyAccessExpression(e)) return isPassedOn(e) ? [] : held(e.expression, e.name.text);
    if (ts.isCallExpression(e)) {
      if (e.expression.getText() === 'Object.assign') return e.arguments.flatMap(objects);
      const fn = functionCalled(e);
      if (!fn) throw lost(e, 'it is not a function of the site');
      const through = fn.name && HANDS_BACK.has(fn.name.text) ? [...e.arguments] : [];
      return [...returned(fn), ...through].flatMap(objects);
    }
    throw lost(e, 'it is not an object written out');
  }

  /** Every object a name can stand for. */
  function behind(id: ts.Identifier): Written[] {
    const declared = meaning(id);
    if (declared && ts.isParameter(declared) && ts.isIdentifier(declared.name)) {
      return [...handedIn(declared).flatMap(objects), ...changes(declared)];
    }
    if (declared && ts.isVariableDeclaration(declared) && ts.isVariableDeclarationList(declared.parent) && !ts.isForOfStatement(declared.parent.parent)) {
      return [...(declared.initializer ? objects(declared.initializer) : []), ...changes(declared)];
    }
    if (declared && ts.isBindingElement(declared) && !declared.dotDotDotToken) {
      // `const { params } = ...`, or the same in a function's brackets.
      const word = written(declared.propertyName ?? (declared.name as ts.Identifier));
      const owner = declared.parent.parent;
      const from = ts.isParameter(owner) ? handedIn(owner) : ts.isVariableDeclaration(owner) && owner.initializer ? [owner.initializer] : [];
      if (word && from.length) {
        return [...from.flatMap((e) => held(e, word)), ...(declared.initializer ? objects(declared.initializer) : []), ...changes(declared)];
      }
    }
    throw lost(id, 'what it stands for cannot be found');
  }

  /** What an object holds under one of its words. */
  function held(e: ts.Expression, word: string): Written[] {
    let found = false;
    // An object can hold itself (`p = { ...p, word }`), so each is looked at once.
    const seen = new Set<Written>();
    const look = (from: ts.Expression): Written[] =>
      objects(from).flatMap((o) => {
        if (seen.has(o)) return [];
        seen.add(o);
        if (isLater(o)) {
          if (o.word !== word) return [];
          found = true;
          return objects(o.value);
        }
        return o.properties.flatMap((p) => {
          if (ts.isSpreadAssignment(p)) return look(p.expression);
          if (written(p.name) !== word) return [];
          found = true;
          if (ts.isPropertyAssignment(p)) return objects(p.initializer);
          if (ts.isShorthandPropertyAssignment(p)) return objects(p.name);
          throw lost(p, 'it is a function');
        });
      });
    const all = look(e);
    if (!found) throw lost(e, `there is no "${word}" on it`);
    return all;
  }

  const words = new Map<string, Set<string>>();
  const add = (word: string, at: ts.Node) => {
    words.set(word, (words.get(word) ?? new Set()).add(at.getSourceFile().fileName.slice(1)));
  };

  const noted = new Set<Written>();

  function note(all: Written[]): void {
    for (const o of all) {
      if (noted.has(o)) continue;
      noted.add(o);
      if (isLater(o)) {
        add(o.word, o.value);
        continue;
      }
      for (const p of o.properties) {
        if (ts.isSpreadAssignment(p)) {
          note(objects(p.expression));
          continue;
        }
        const word = written(p.name);
        if (!word) throw lost(p, 'the word is worked out as it runs');
        add(word, p);
      }
    }
  }

  // From the browser: whatever is handed to Google's own function. Only
  // lib/tracker.ts and the page head call it, so everything a page or a helper
  // sends is reached from there. What the page head sets rides on every event.
  for (const call of calls) {
    const callee = call.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : '';
    if (name !== 'gtag') continue;
    const [command, second, third] = call.arguments;
    const said = quoted(command);
    if (said === 'event' || said === 'config') {
      if (third) note(objects(third));
    } else if (said === 'set') {
      const word = quoted(second);
      if (word) add(word, second);
      else note(objects(second));
    } else if (said !== 'js' && said !== 'consent') {
      throw lost(call, 'it is not a command this test knows');
    }
  }

  // From the server: each list of events, written as { name, params }.
  for (const list of lists) {
    const given = ts.isPropertyAssignment(list) ? list.initializer : undefined;
    const each = given && ts.isCallExpression(given) && /\.events\.map$/.test(given.expression.getText()) ? given.arguments[0] : undefined;
    const events = given && ts.isArrayLiteralExpression(given) ? [...given.elements] : isFn(each) ? returned(each) : undefined;
    if (!events) throw lost(list, 'the list of events is not written out');
    for (const event of events) note(held(event, 'params'));
  }

  return words;
}
