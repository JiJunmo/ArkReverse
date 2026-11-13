import assert from "node:assert/strict";
import test from "node:test";
import { Script } from "node:vm";
import { renderReadableSourceFile } from "../src/readable-source.js";
import type { FunctionSummary } from "../src/model.js";
import type { SourceFileSummary, SourceFunctionSummary } from "../src/source-project.js";

test("renders recovered names, classes, methods, strings, and user parameters", () => {
  const constructor = sourceFunction("constructor-key", "__ark_impl_10", "constructor", "BuildProfile", "constructor");
  const method = sourceFunction("method-key", "__ark_impl_20", "onClose", "BuildProfile.onClose", "method");
  const topLevel = sourceFunction("top-key", "__ark_impl_30", "getMessage", "getMessage", "top-level");
  const file: SourceFileSummary = { id: "source-file:BuildProfile.js", path: "BuildProfile.js", name: "BuildProfile.js",
    moduleName: "L&demo/BuildProfile&1.0.0;", pathEvidence: "module", imports: [], exports: [],
    classes: [{ id: "class", name: "BuildProfile", constructorFunctionId: constructor.id, constructor,
      methods: [method], confidence: "exact", baseClass: null }], functions: [topLevel], internalFunctions: [], functionCount: 3 };
  const runtime = [
    "function __ark_impl_10(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "    return __ark_thisValue;",
    "}",
    "async function __ark_impl_20(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {",
    "    const text = \"keep __ark_thisValue text\";",
    "    return __ark_thisValue.close(arg0);",
    "}",
    "function __ark_impl_30(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {",
    "    return \"visible string\" + arg0;",
    "}",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  assert.match(output, /class BuildProfile \{/);
  assert.match(output, /constructor\(\) \{\s*\}/);
  assert.match(output, /async onClose\(arg0\)/);
  assert.match(output, /this\.close\(arg0\)/);
  assert.match(output, /"keep __ark_thisValue text"/);
  assert.match(output, /function getMessage\(arg0\)/);
  assert.match(output, /"visible string"/);
  assert.doesNotMatch(output, /function __ark_impl_/);
  assert.doesNotMatch(output, /onClose\(__ark_env/);
});

test("preserves required parentheses around member-valued conditions", () => {
  const fn = sourceFunction("guard-key", "__ark_impl_10", "check", "check", "top-level");
  const file: SourceFileSummary = { id: "guard", path: "guard.js", name: "guard.js", moduleName: "guard",
    pathEvidence: "module", imports: [], exports: [], classes: [], functions: [fn], internalFunctions: [], functionCount: 1 };
  const output = renderReadableSourceFile(file, [
    "function __ark_impl_10(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "    const tmp0 = __ark_thisValue.eventManager;",
    "    if (tmp0) {",
    "        __ark_thisValue.eventManager.unregister();",
    "    }",
    "}",
  ].join("\n"));
  assert.match(output, /if \(this\.eventManager\)/);
  assert.doesNotThrow(() => new Script(output));
});

test("places fresh closures at their creation site with recovered names", () => {
  const parent = sourceFunction("parent-key", "__ark_impl_parent", "install", "install", "top-level");
  const child = sourceFunction("child-key", "__ark_impl_child", "handleClick", "handleClick", "internal");
  const file: SourceFileSummary = { id: "source-file:closures.js", path: "closures.js", name: "closures.js",
    moduleName: "L&demo/closures&1.0.0;", pathEvidence: "module", imports: [], exports: [], classes: [],
    functions: [parent], internalFunctions: [child], functionCount: 2 };
  const runtime = [
    "function __ark_impl_parent(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "    const callback = __ark_createClosure(\"child-key\", __ark_env, \"#*#handleClick\", 1);",
    "    return callback;",
    "}",
    "function __ark_impl_child(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {",
    "    return arg0;",
    "}",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  assert.match(output, /const callback = \(function handleClick\(arg0\)/);
  assert.doesNotMatch(output, /__ark_createClosure\("child-key"/);
  assert.match(output, /function handleClick\(arg0\)/);
});

test("applies user rename overlays by entity identity without replacing string contents", () => {
  const parent = sourceFunction("parent-key", "__ark_impl_parent", "install", "install", "top-level");
  const child = sourceFunction("child-key", "__ark_impl_child", "handleClick", "handleClick", "internal");
  const file: SourceFileSummary = { id: "source-file:overlay.js", path: "overlay.js", name: "overlay.js",
    moduleName: "L&demo/overlay&;", pathEvidence: "module", imports: [], exports: [], classes: [],
    functions: [parent], internalFunctions: [child], functionCount: 2 };
  const runtime = [
    "function __ark_impl_parent(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "  const callback = __ark_createClosure(\"child-key\", __ark_env, \"#*#handleClick\", 1);",
    "  return [callback, \"handleClick\"];",
    "}",
    "function __ark_impl_child(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return 1; }",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime, new Map([["child-key", "onUserTap"]]));
  assert.match(output, /const callback = \(function onUserTap\(\)/);
  assert.match(output, /function onUserTap\(\)/);
  assert.match(output, /"handleClick"/);
  assert.doesNotMatch(output, /"onUserTap"/);
});

test("keeps per-call class and method construction instead of sharing global identities", () => {
  const constructor = sourceFunction("constructor-key", "__ark_impl_constructor", "constructor",
    "BuildProfile", "constructor");
  const method = sourceFunction("method-key", "__ark_impl_method", "onClose",
    "BuildProfile.onClose", "method");
  const initializer = sourceFunction("initializer-key", "__ark_impl_initializer", "initialize",
    "initialize", "top-level");
  const file: SourceFileSummary = { id: "source-file:runtime.js", path: "runtime.js", name: "runtime.js",
    moduleName: "L&demo/runtime&1.0.0;", pathEvidence: "module", imports: [], exports: [],
    classes: [{ id: "class", name: "BuildProfile", constructorFunctionId: constructor.id, constructor,
      methods: [method], confidence: "exact", baseClass: null }], functions: [initializer], internalFunctions: [], functionCount: 3 };
  const runtime = [
    "function __ark_impl_constructor(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "function __ark_impl_method(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return 1; }",
    "function __ark_impl_initializer(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "  const klass = __ark_createClass(\"constructor-key\", __ark_env, \"scope\", 0, chooseBase(), [{ key: \"onClose\" }]);",
    "  const method = __ark_createMethod(\"method-key\", __ark_env, \"scope\", 0, klass.prototype);",
    "  const text = \"__ark_createMethod(\\\"method-key\\\", __ark_env)\";",
    "  return [klass, method, text];",
    "}",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  assert.match(output, /const klass = __ark_createClass\("constructor-key", __ark_env/);
  assert.match(output, /const method = __ark_createMethod\("method-key", __ark_env/);
  assert.match(output, /"__ark_createMethod\(\\"method-key\\", __ark_env\)"/);
  assert.match(output, /chooseBase\(\)/);
});

test("retains unresolved environments and lazy imports instead of guessing names from lexical guards", () => {
  const constructor = sourceFunction("constructor-key", "__ark_impl_constructor", "constructor",
    "MyAbilityStage", "constructor");
  const method = sourceFunction("on-create-key", "__ark_impl_on_create", "onCreate",
    "MyAbilityStage.onCreate", "method");
  const callback = sourceFunction("callback-key", "__ark_impl_callback", "匿名函数",
    "MyAbilityStage.onCreate.匿名函数", "internal");
  const file: SourceFileSummary = { id: "source-file:MyAbilityStage.js", path: "MyAbilityStage.js",
    name: "MyAbilityStage.js", moduleName: "L&phone/MyAbilityStage&;", pathEvidence: "module",
    imports: [], exports: [], classes: [{ id: "class", name: "MyAbilityStage",
      constructorFunctionId: constructor.id, constructor, methods: [method], confidence: "exact", baseClass: null }],
    functions: [], internalFunctions: [callback], functionCount: 3 };
  const runtime = [
    "function __ark_impl_constructor(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "async function __ark_impl_on_create(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) {",
    "    let tmp11;",
    "    let tmp39;",
    "    __ark_env = __ark_pushLexicalEnvironment(__ark_env, 1);",
    "    __ark_storeLexical(__ark_env, 0, 0, __ark_thisValue);",
    "    const tmp4 = __ark_loadExternalModule(\"L&phone/MyAbilityStage&;\", 29, true);",
    "    tmp11 = tmp4;",
    "    __ark_definedLexical(tmp4, \"WalletLog\");",
    "    const tmp29 = tmp11.i;",
    "    tmp39 = tmp29;",
    "    const tmp46 = __ark_loadLexical(__ark_env, 1, 0);",
    "    const tmp49 = tmp46;",
    "    __ark_definedLexical(tmp46, \"t134\");",
    "    const tmp57 = \"onCreate start\";",
    "    __ark_call(tmp39, tmp11, [tmp49, tmp57]);",
    "    const tmp66 = __ark_loadLexical(__ark_env, 0, 0);",
    "    const tmp69 = tmp66.initProcessInfo();",
    "    const tmp70 = await tmp69;",
    "    const tmp1 = tmp70;",
    "    const tmp2 = tmp1;",
    "    const tmp8 = __ark_loadLexical(__ark_env, 0, 0);",
    "    const tmp10 = tmp8.isSnapShotStart();",
    "    if (!tmp10) {",
    "        const tmp47 = __ark_loadLexical(__ark_env, 0, 0);",
    "        tmp47.preLoad();",
    "        const tmp50 = __ark_loadLexical(__ark_env, 0, 0);",
    "        tmp50.dynamicInitAsync().then(__ark_createClosure(\"callback-key\", __ark_env, \"#*#\", 0));",
    "        const tmp55 = void 0;",
    "        return tmp55;",
    "    }",
    "}",
    "function __ark_impl_callback(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return void 0; }",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  // No initializer proves the parent environment; no import descriptor proves
  // WalletLog's binding. The old replacement silently invented global names.
  assert.match(output, /__ark_loadExternalModule\("L&phone\/MyAbilityStage&;", 29, true\)/);
  assert.match(output, /await __ark_loadLexical\(__ark_env, 0, 0\)\.initProcessInfo\(\);/);
  assert.match(output, /\.dynamicInitAsync\(\)\.then\(\(function anonymous_1/);
  assert.match(output, /return;/);
  assert.match(output, /__ark_loadLexical\(__ark_env, 1, 0\)/);
  assert.doesNotMatch(output, /__ark_call\(WalletLog\.i/);
  assert.doesNotMatch(output, /^\s*WalletLog\.i;\s*$/m);
});

test("retains proven local cells, matching super receivers and nested chained callbacks", () => {
  const constructor = sourceFunction("constructor-key", "__ark_impl_constructor", "constructor",
    "MainAbility", "constructor");
  const method = sourceFunction("method-key", "__ark_impl_method", "onWindowStageCreate",
    "MainAbility.onWindowStageCreate", "method");
  const fulfilled = sourceFunction("fulfilled-key", "__ark_impl_fulfilled", "匿名函数",
    "MainAbility.onWindowStageCreate.匿名函数1", "internal");
  const rejected = sourceFunction("rejected-key", "__ark_impl_rejected", "匿名函数",
    "MainAbility.onWindowStageCreate.匿名函数2", "internal");
  const file: SourceFileSummary = { id: "source-file:MainAbility.js", path: "MainAbility.js",
    name: "MainAbility.js", moduleName: "L&phone/MainAbility&;", pathEvidence: "module",
    imports: [], exports: [], classes: [{ id: "class", name: "MainAbility",
      constructorFunctionId: constructor.id, constructor, methods: [method], confidence: "exact", baseClass: null }],
    functions: [], internalFunctions: [fulfilled, rejected], functionCount: 4 };
  const runtime = [
    "function __ark_impl_constructor(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "function __ark_impl_method(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {",
    "  __ark_env = __ark_pushLexicalEnvironment(__ark_env, 2);",
    "  __ark_storeLexical(__ark_env, 0, 1, __ark_thisValue);",
    "  __ark_storeLexical(__ark_env, 0, 0, arg0);",
    "  const tmp0 = __ark_loadLexical(__ark_env, 0, 1);",
    "  const tmp1 = __ark_superGet(__ark_funcObj, tmp0, \"onWindowStageCreate\");",
    "  const tmp2 = __ark_loadLexical(__ark_env, 0, 0);",
    "  __ark_call(tmp1, tmp0, [tmp2]);",
    "  tmp2.getMainWindow().then(__ark_createClosure(\"fulfilled-key\", __ark_env, \"#*#\", 1)).catch(__ark_createClosure(\"rejected-key\", __ark_env, \"#*#\", 1));",
    "}",
    "function __ark_impl_fulfilled(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) { return arg0; }",
    "function __ark_impl_rejected(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) { throw arg0; }",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  // A temporary can disappear; verify the receiver identity, not its spelling.
  assert.match(output, /__ark_call\(__ark_superGet\(MainAbility\.prototype\["onWindowStageCreate"\], ([$\w]+), "onWindowStageCreate"\), \1, \[/);
  assert.match(output, /let capture0 = __ark_hole, capture1 = __ark_hole/);
  assert.match(output, /\.getMainWindow\(\)\.then\(\(function anonymous_1/);
  assert.match(output, /\.catch\(\(function anonymous_2/);
  assert.doesNotMatch(output, /__ark_(?:createClosure|pushLexicalEnvironment|loadLexical|storeLexical)/);
  assert.doesNotMatch(output, /thenanonymous/);
});

test("folds stable phi forwarding, optional-property diamonds and boolean joins", () => {
  const constructor = sourceFunction("constructor-key", "__ark_impl_constructor", "constructor",
    "MainAbility", "constructor");
  const method = sourceFunction("method-key", "__ark_impl_method", "onCreate", "MainAbility.onCreate", "method");
  const file: SourceFileSummary = { id: "source-file:MainAbility.js", path: "MainAbility.js",
    name: "MainAbility.js", moduleName: "L&phone/MainAbility&;", pathEvidence: "module",
    imports: [], exports: [], classes: [{ id: "class", name: "MainAbility",
      constructorFunctionId: constructor.id, constructor, methods: [method], confidence: "exact", baseClass: null }],
    functions: [], internalFunctions: [], functionCount: 2 };
  const runtime = [
    "function __ark_impl_constructor(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue) { return __ark_thisValue; }",
    "function __ark_impl_method(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {",
    "    let phi0;",
    "    let phi1;",
    "    let phi2;",
    "    let phi3;",
    "    let phi4;",
    "    let phi5;",
    "    let tmp0;",
    "    let tmp1;",
    "    let tmp2;",
    "    let tmp3;",
    "    let tmp4;",
    "    let tmp5;",
    "    tmp0 = Action.ONE === arg0.action;",
    "    if (tmp0) {",
    "        phi0 = tmp0;",
    "        phi1 = arg0;",
    "    }",
    "    else {",
    "        phi0 = Action.TWO === arg0.action;",
    "        phi1 = arg0;",
    "    }",
    "    if (phi0) {",
    "        phi2 = phi0;",
    "        phi3 = phi1;",
    "    }",
    "    else {",
    "        if (null !== arg0) {",
    "            if (void 0 !== arg0) {",
    "                tmp1 = arg0.parameters;",
    "                if (null !== tmp1) {",
    "                    if (void 0 !== tmp1) {",
    "                        phi4 = tmp1.dispatcherName;",
    "                    }",
    "                    else {",
    "                        tmp2 = void 0;",
    "                        tmp3 = tmp2;",
    "                        phi4 = tmp3;",
    "                    }",
    "                }",
    "                else {",
    "                    tmp2 = void 0;",
    "                    tmp3 = tmp2;",
    "                    phi4 = tmp3;",
    "                }",
    "            }",
    "            else {",
    "                tmp4 = void 0;",
    "                tmp5 = tmp4;",
    "                phi4 = tmp5;",
    "            }",
    "        }",
    "        else {",
    "            tmp4 = void 0;",
    "            tmp5 = tmp4;",
    "            phi4 = tmp5;",
    "        }",
    "        phi2 = \"FAPageDispatcher\" === phi4;",
    "        phi3 = phi1;",
    "    }",
    "    if (phi2) {",
    "        phi5 = phi2;",
    "    }",
    "    else {",
    "        phi5 = Action.THREE === phi3.action;",
    "    }",
    "    if (phi5) {",
    "        __ark_thisValue.hit(phi3);",
    "    }",
    "}",
  ].join("\n");
  const output = renderReadableSourceFile(file, runtime);
  assert.match(output, /Action\.ONE === arg0\.action \|\| Action\.TWO === arg0\.action/);
  assert.match(output, /"FAPageDispatcher" === arg0\?\.parameters\?\.dispatcherName/);
  assert.match(output, /Action\.THREE === arg0\.action/);
  assert.match(output, /this\.hit\(arg0\)/);
  assert.doesNotMatch(output, /\b(?:phi|tmp)\d+\b/);
});

function sourceFunction(id: string, emittedName: string, symbolName: string, qualifiedName: string,
                        memberKind: SourceFunctionSummary["memberKind"]): SourceFunctionSummary {
  const base: FunctionSummary = { id, entityId: id, displayName: symbolName, emittedName, status: "emitted",
    reasons: [], blocks: 1, operations: 1, instructions: 1, opaqueOperations: 0 };
  return { ...base, symbolName, qualifiedName, memberKind, sourcePath: "BuildProfile.js",
    sourceLine: null, className: memberKind === "top-level" ? null : "BuildProfile" };
}
