// check-added-lines.py が呼ぶ。TS / JS のファイル 1 つについて、指定の行の壊し方を 1 つずつ当てた全文を JSON で返す。
//   node scripts/sabotage.mjs <ファイル> <行,行,...>   (repo の一番上で打つ。typescript は extension/node_modules の物)
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const ts = createRequire(`${process.cwd()}/extension/package.json`)("typescript");
const [file, lines] = process.argv.slice(2);
const wanted = new Set(lines.split(",").map(Number));
const code = readFileSync(file, "utf8");
const parse = (text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
const sf = parse(code);
if (sf.parseDiagnostics.length) throw new Error(`${file} が文法に合わない`);
const K = ts.SyntaxKind;
const FLIP = {
  [K.GreaterThanToken]: ">=", [K.GreaterThanEqualsToken]: ">", [K.LessThanToken]: "<=", [K.LessThanEqualsToken]: "<",
  [K.EqualsEqualsEqualsToken]: "!==", [K.ExclamationEqualsEqualsToken]: "===",
};
const out = new Map();

// at は壊れる所の先頭。複数行の式でも、足した行にある部分だけを壊すために、式の先頭とは別に渡す。
function add(at, [start, end], text) {
  const line = sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1;
  const was = code.slice(start, end);
  if (!wanted.has(line) || was === text) return;
  const broken = code.slice(0, start) + text + code.slice(end);
  if (parse(broken).parseDiagnostics.length) throw new Error(`${file}:${line} 壊した後が文法に合わない: ${was} → ${text}`);
  out.set(`${start}:${end}:${text}`, { line, was, text, code: broken });
}
const src = (n) => n.getText(sf);
const span = (n) => [n.getStart(sf), n.getEnd()];
const cut = (list, i) => i + 1 < list.length ? [list[i].getStart(sf), list[i + 1].getStart(sf)]
  : i ? [list[i - 1].getEnd(), list[i].getEnd()] : [list[i].getStart(sf), list.end];

(function visit(n) {
  if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isImportDeclaration(n) || ts.isTypeNode(n)) return;
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken;
    if ([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken].includes(op.kind)) {
      add(n.right, span(n), `(${src(n.left)})`);
      add(n.left, span(n), `(${src(n.right)})`);
    }
    if (FLIP[op.kind]) add(op, span(n), `${src(n.left)} ${FLIP[op.kind]} ${src(n.right)}`);
  }
  if (ts.isIfStatement(n)) for (const text of ["true", "false"]) add(n.expression, span(n.expression), text);
  if (ts.isConditionalExpression(n)) for (const kept of [n.whenTrue, n.whenFalse]) add(n, span(n), `(${src(kept)})`);
  if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) add(n, span(n), `!${src(n)}`);
  if (ts.isNumericLiteral(n) && Number(n.text) >= 100) add(n, span(n), String(Number(n.text) * 10));
  if (ts.isExpressionStatement(n)) add(n, span(n), ";");
  if (ts.isCallExpression(n) && n.arguments.length > 1) add(n.arguments.at(-1), cut(n.arguments, n.arguments.length - 1), "");
  if (ts.isObjectLiteralExpression(n)) {
    n.properties.forEach((p, i) => add(p, cut(n.properties, i), ""));
    // { ...x } → x: 元を書き換えないための写しをやめる
    if (n.properties.length === 1 && ts.isSpreadAssignment(n.properties[0])) add(n, span(n), src(n.properties[0].expression));
  }
  if (ts.isStringLiteral(n)) for (const m of src(n).matchAll(/:not\([^)]*\)/g)) {
    const start = n.getStart(sf) + m.index;
    add(n, [start, start + m[0].length], "");
  }
  ts.forEachChild(n, visit);
})(sf);
console.log(JSON.stringify([...out.values()]));
