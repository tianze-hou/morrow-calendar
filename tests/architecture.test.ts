import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
function source(relative: string) {
  const filename = path.join(root, relative);
  return ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
}
function files(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const filename = path.join(directory, entry.name);
    return entry.isDirectory() ? files(filename) : /\.tsx?$/.test(entry.name) ? [filename] : [];
  });
}

test('browser HTTP access stays behind the client transport', () => {
  const owners = new Set<string>();
  let fetchCount = 0;
  for (const filename of files(path.join(root, 'src'))) {
    const relative = path.relative(root, filename).replaceAll('\\', '/');
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        if ((ts.isIdentifier(expression) && expression.text === 'fetch')
          || (ts.isPropertyAccessExpression(expression) && expression.name.text === 'fetch')) {
          owners.add(relative);
          fetchCount += 1;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source(relative));
  }
  assert.deepEqual([...owners], ['src/api/client.ts']);
  assert.equal(fetchCount, 1, 'JSON and ICS requests must share one fetch transport');
});

test('draft conversion remains independent of UI, HTTP and server modules', () => {
  const imports = source('src/lib/event-draft.ts').statements
    .filter(ts.isImportDeclaration)
    .map(node => (node.moduleSpecifier as ts.StringLiteral).text);
  assert.deepEqual(imports.sort(), ['../../shared/types', 'dayjs']);
});

test('client consumes shared response types instead of defining a parallel envelope', () => {
  const client = source('src/api/client.ts');
  const imports = client.statements.filter(ts.isImportDeclaration);
  const shared = imports.find(node => (node.moduleSpecifier as ts.StringLiteral).text === '../../shared/types');
  assert.ok(shared?.importClause?.namedBindings && ts.isNamedImports(shared.importClause.namedBindings));
  const names = shared.importClause.namedBindings.elements.map(node => node.name.text);
  for (const name of ['ApiResponse', 'ApiSuccess', 'ApiFailure']) assert.ok(names.includes(name));
  const duplicates = client.statements.filter(node =>
    (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
    && ['Envelope', 'ApiResponse', 'ApiSuccess', 'ApiFailure'].includes(node.name.text));
  assert.equal(duplicates.length, 0);
});

test('App range loads use the complete-list API instead of the single-page compatibility API', () => {
  const methods: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'api') {
      methods.push(node.expression.name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source('src/App.tsx'));
  assert.equal(methods.filter(method => method === 'listAll').length, 2);
  assert.equal(methods.includes('list'), false);
});

test('TrashPanel wires both loaded-count and deletion confirmation to the shared total summary', () => {
  const expressions: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'summary') expressions.push(node.name.text);
    ts.forEachChild(node, visit);
  }
  visit(source('src/components/TrashPanel.tsx'));
  assert.ok(expressions.includes('countLabel'));
  assert.ok(expressions.includes('confirmation'));
});
