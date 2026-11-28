import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectSourceSymbols,
  type SourceSymbolSeed,
} from "../src/source-symbols.js";
test("renderer identities bind lexical references; comments, literal text, shadowed locals and other receivers stay unbound", () => {
  const text =
    '// 中文 😀 foo\nfunction foo(){ return foo(); }\nfunction caller(foo){ return foo(); }\nconst value="foo"; foo();\nclass A { same(){ return this.same(); } }\nclass B { same(){ return this.same(); } }\nunknown.same();';
  const seed = (key: string, source: string): SourceSymbolSeed => ({
    entityKey: key,
    start: text.indexOf(source),
    end: text.indexOf(source) + source.length,
    kind: "function",
  });
  const seeds = [
    seed("foo", "function foo(){ return foo(); }"),
    seed("caller", "function caller(foo){ return foo(); }"),
    seed("a", "same(){ return this.same(); }"),
    {
      ...seed("b", "same(){ return this.same(); }"),
      start: text.lastIndexOf("same(){"),
      end: text.lastIndexOf("same(){") + "same(){ return this.same(); }".length,
    },
  ];
  const symbols = inspectSourceSymbols(text, seeds);
  assert.equal(
    symbols.filter(
      (item) => item.entityKeys.includes("foo") && item.role === "reference",
    ).length,
    2,
  );
  const a = symbols.find(
    (item) => item.start === text.indexOf("this.same") + 5,
  )!;
  assert.deepEqual(a.entityKeys, ["a"]);
  assert.equal(a.exact, false);
  assert.deepEqual(
    symbols.find((item) => item.start === text.lastIndexOf("this.same") + 5)!
      .entityKeys,
    ["b"],
  );
  assert.ok(!symbols.some((item) => item.start === text.indexOf('"foo"') + 1));
  assert.ok(
    !symbols.some((item) => item.start >= text.indexOf("unknown.same")),
  );
  assert.equal(text.slice(symbols[0]!.start, symbols[0]!.end), "foo");
});
test("an explicitly resolved module import binds only unshadowed identifier uses", () => {
  const text =
    'new Imported(); function f(Imported){ return Imported; } const s="Imported";';
  const symbols = inspectSourceSymbols(
    text,
    [],
    new Map([["Imported", ["module-target"]]]),
  );
  assert.equal(symbols.length, 1);
  assert.equal(symbols[0]!.start, 4);
  assert.equal(symbols[0]!.exact, true);
});

test('renderer-owned deferred descriptors bind uses while nested shadows and uncertainty remain visible', () => {
 const text='const deferred={slot:0};function use(){return read(deferred);}function shadow(deferred){return deferred;}';
 const symbols=inspectSourceSymbols(text,[],new Map([['deferred',{entityKeys:['target'],exact:false,localDeclaration:true}]]));
 assert.equal(symbols.length,1);assert.equal(symbols[0]!.start,text.indexOf('read(deferred)')+5);
 assert.deepEqual(symbols[0]!.entityKeys,['target']);assert.equal(symbols[0]!.exact,false);
 assert.equal(inspectSourceSymbols(text,[],new Map([['deferred',['target']]])).length,0,'ordinary locals still shadow imports');
});

test('nested function expressions bind their variable and self without leaking into siblings',()=>{
 const callback='function callback(arg0){return arg0?callback(arg0-1):1;}';
 const text=`function owner(){const tmp0=(${callback});function shadow(tmp0){return tmp0();}return tmp0();}\ncallback();tmp0();`;
 const start=text.indexOf(callback),symbols=inspectSourceSymbols(text,[
  {entityKey:'owner',kind:'function',start:0,end:text.indexOf('\n')},
  {entityKey:'child',kind:'function',start,end:start+callback.length}]);
 assert.equal(symbols.filter(s=>s.entityKeys.includes('child')&&s.role==='definition').length,2);
 const references=symbols.filter(s=>s.entityKeys.includes('child')&&s.role==='reference');assert.equal(references.length,2);
 assert.deepEqual(references.map(s=>text.slice(s.start,s.end)),['callback','tmp0']);
 assert.ok(references.every(s=>s.start<text.indexOf('\n')));
 assert.ok(!symbols.some(s=>s.start===text.indexOf('return tmp0();')+7));
});

test("nested functions never borrow outer identities or receivers; renamed members retain evidence-backed candidates", () => {
  const text =
    "function outer(){ function inner(){ return 1; } return inner(); }\nclass A { renamed(){ function nested(){ return this.original(); } const arrow=()=>this.original(); return this.original(); } }";
  const start = text.indexOf("renamed(){"),
    end = text.lastIndexOf(" }");
  const symbols = inspectSourceSymbols(text, [
    { entityKey: "outer", start: 0, end: text.indexOf("\n"), kind: "function" },
    {
      entityKey: "member",
      start,
      end,
      kind: "function",
      aliases: ["original"],
    },
  ]);
  assert.equal(symbols.filter((item) => item.role === "definition").length, 2);
  assert.equal(
    symbols.filter(
      (item) => item.entityKeys.includes("member") && item.role === "reference",
    ).length,
    2,
  );
  assert.ok(
    !symbols.some((item) => item.start === text.indexOf("this.original") + 5),
  );
  assert.ok(
    !symbols.some((item) => text.slice(item.start, item.end) === "inner"),
  );
});

test("same-file static class method calls resolve as class-member candidates unless class identifier is shadowed", () => {
  const text =
    "class Helper { static run() { return 1; } }\nfunction caller() { return Helper.run(); }\nfunction shadowed(Helper) { return Helper.run(); }";
  const classNameStart = text.indexOf("Helper");
  const runStart = text.indexOf("static run()");
  const runEnd = text.indexOf(" }", runStart) + 2;
  const symbols = inspectSourceSymbols(text, [
    { entityKey: "cls:Helper", start: classNameStart, end: classNameStart + "Helper".length, kind: "class" },
    { entityKey: "fn:Helper.run", start: runStart, end: runEnd, kind: "function", aliases: ["run"] },
  ]);
  const callStart = text.indexOf("Helper.run()") + "Helper.".length;
  const shadowedStart = text.lastIndexOf("Helper.run()") + "Helper.".length;
  const ref = symbols.find((item) => item.start === callStart && item.role === "reference");
  assert.ok(ref);
  assert.deepEqual(ref.entityKeys, ["fn:Helper.run"]);
  assert.equal(ref.exact, false);
  assert.ok(!symbols.some((item) => item.start === shadowedStart));
});

test("re-export specifiers and aliased local exports resolve their formal module targets", () => {
  const text = [
    'export { DaoMain } from "@normalized:N&&&pkg/DaoMain&1.0";',
    'export { DaoMain as PublicDao } from "@normalized:N&&&pkg/DaoMain&1.0";',
    "class p756 { constructor() {} }",
    "export { p756 as PublicEntry };",
  ].join("\n");
  const classStart = text.indexOf("p756");
  const symbols = inspectSourceSymbols(
    text,
    [{ entityKey: "local-class", start: classStart, end: classStart + 4, kind: "class" }],
    new Map(),
    undefined,
    new Map([["@normalized:N&&&pkg/DaoMain&1.0\0DaoMain", { entityKeys: ["dao-main-ctor"], exact: true }]]),
  );
  const daoSymbols = symbols.filter((item) => item.entityKeys.includes("dao-main-ctor"));
  assert.deepEqual(
    daoSymbols.map((item) => text.slice(item.start, item.end)),
    ["DaoMain", "DaoMain", "PublicDao"],
  );
  assert.ok(daoSymbols.every((item) => item.exact && item.reason === "module-reexport-binding"));
  const localExportSymbols = symbols.filter(
    (item) => item.entityKeys.includes("local-class") && item.role === "reference",
  );
  assert.deepEqual(
    localExportSymbols.map((item) => text.slice(item.start, item.end)),
    ["p756", "PublicEntry"],
  );
});
