/** Turn a script into the body of a CommonJS `main()` function. Dynamic Workers reject `new Function`. */
export function rewriteToCjs(source: string): string {
  let text = source.startsWith("#!") ? source.slice(source.indexOf("\n") + 1) : source;
  text = text.replace(/import\s*\(\s*(['"])([^'"]+)\1\s*\)/g, "Promise.resolve(require($1$2$1))");
  text = text.replace(/import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2\s*;?/g, 'const $1 = require("$3");');
  text = text.replace(
    /import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([^}]+)\}\s+from\s+(['"])([^'"]+)\3\s*;?/g,
    'const $1 = require("$4"); const {$2} = $1;',
  );
  text = text.replace(/import\s+\{([^}]+)\}\s+from\s+(['"])([^'"]+)\2\s*;?/g, "const {$1} = require(\"$3\");");
  text = text.replace(/import\s+([A-Za-z_$][\w$]*)\s+from\s+(['"])([^'"]+)\2\s*;?/g, 'const $1 = require("$3");');
  text = text.replace(/import\s+(['"])([^'"]+)\1\s*;?/g, 'require("$2");');
  text = text.replace(/export\s+default\s+/g, "module.exports = ");
  text = text.replace(/export\s+(async\s+)?function\s+(\*?)\s*([A-Za-z_$][\w$]*)/g, "$1function $2$3");
  text = text.replace(/export\s+class\s+([A-Za-z_$][\w$]*)/g, "class $1");
  text = text.replace(/export\s+(const|let|var)\s+/g, "$1 ");
  return text;
}

export function wrapUserModule(source: string, asyncMain = false): string {
  const head = asyncMain ? "export async function main" : "export function main";
  return `${head}(require, module, exports, __filename, __dirname, process, Buffer, console) {\n"use strict";\n${rewriteToCjs(source)}\n}\n`;
}

export function wrapJsonModule(source: string): string {
  return `export function main(require, module, exports, __filename, __dirname, process, Buffer, console) {\nmodule.exports = ${JSON.stringify(JSON.parse(source))};\n}\n`;
}
