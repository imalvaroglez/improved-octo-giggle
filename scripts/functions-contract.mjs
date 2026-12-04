import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function objectValue(node) {
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  const value = {};
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property) || !property.name || !property.initializer) return undefined;
    const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
      ? property.name.text
      : undefined;
    const parsed = expressionValue(property.initializer);
    if (key === undefined || parsed === undefined) return undefined;
    value[key] = parsed;
  }
  return value;
}

function expressionValue(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isObjectLiteralExpression(node)) return objectValue(node);
  if (ts.isArrayLiteralExpression(node)) {
    const values = node.elements.map(expressionValue);
    return values.some((value) => value === undefined) ? undefined : values;
  }
  return undefined;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function callableExports(entrySource) {
  const source = ts.createSourceFile("functions/src/index.mjs", entrySource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const exports = [];
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue;
    for (const element of statement.exportClause.elements) {
      exports.push({ name: element.name.text, module: statement.moduleSpecifier.text });
    }
  }
  return exports;
}

function exportedVariable(source, name) {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isExported = statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
    }
  }
  return undefined;
}

function readOnCallOptions(declaration) {
  const initializer = declaration?.initializer;
  if (!initializer || !ts.isCallExpression(initializer)) return undefined;
  const expression = initializer.expression;
  if (!(ts.isIdentifier(expression) && expression.text === "onCall")) return undefined;
  const options = initializer.arguments[0];
  return options && ts.isObjectLiteralExpression(options) ? objectValue(options) : undefined;
}

export function collectCallableContractIssues({ contract, entrySource, readModule }) {
  const issues = [];
  if (!Array.isArray(contract?.callables) || !contract?.sourceOptions || typeof readModule !== "function") {
    return [{ code: "invalid-contract", name: "", message: "El contrato o el lector de fuentes está incompleto." }];
  }

  const declared = new Set(contract.callables);
  if (declared.size !== contract.callables.length) {
    issues.push({ code: "duplicate-contract-name", name: "", message: "El contrato contiene funciones duplicadas." });
  }

  let exports;
  try {
    exports = callableExports(entrySource);
  } catch {
    return [{ code: "entry-unavailable", name: "", message: "No se pudo analizar el índice de funciones." }];
  }
  const byName = new Map(exports.map((item) => [item.name, item]));

  for (const name of declared) {
    if (!byName.has(name)) issues.push({ code: "missing-export", name, message: "La función declarada no se exporta desde functions/src/index.mjs." });
  }
  for (const { name } of exports) {
    if (!declared.has(name)) issues.push({ code: "unexpected-export", name, message: "La función exportada no está en el contrato declarativo." });
  }

  const parsedModules = new Map();
  for (const { name, module } of exports) {
    let source = parsedModules.get(module);
    if (source === undefined) {
      try {
        source = ts.createSourceFile(module, readModule(module), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        parsedModules.set(module, source);
      } catch {
        parsedModules.set(module, null);
        issues.push({ code: "source-unavailable", name, message: `No se pudo leer el módulo fuente de ${name}.` });
        continue;
      }
    }
    if (!source) continue;
    const declaration = exportedVariable(source, name);
    if (!declaration) {
      issues.push({ code: "not-callable", name, message: `La exportación ${name} no es una constante declarada en el módulo.` });
      continue;
    }
    const actualOptions = readOnCallOptions(declaration);
    if (!actualOptions) {
      issues.push({ code: "not-callable", name, message: `La exportación ${name} no usa onCall con opciones estáticas completas.` });
      continue;
    }
    if (stableJson(actualOptions) !== stableJson(contract.sourceOptions)) {
      issues.push({ code: "options-mismatch", name, message: `Las opciones de ${name} difieren del contrato declarativo.` });
    }
  }
  return issues;
}
