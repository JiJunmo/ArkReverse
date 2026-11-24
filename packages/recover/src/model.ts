/** Target-language-neutral expressions recovered from reviewed SIR semantics. */
export type RecoveredBinaryOperator = "+" | "-" | "*" | "/" | "%" | "**" |
  "<" | "<=" | ">" | ">=" | "==" | "!=" | "===" | "!==" | "in" | "instanceof" |
  "&" | "|" | "^" | "<<" | ">>" | ">>>";
export type RecoveredUnaryOperator = "numeric" | "++" | "--" | "+" | "-" | "~" | "!" | "typeof";
export type RecoveredIntrinsic = "call" | "apply" | "load-global" | "construct" | "define-own" |
  "get-iterator" | "assert-object" | "lexical-runtime" | "create-closure" | "hole" | "module-runtime" |
  "class-runtime" | "rest-arguments";
// Module cells are shared application state and therefore only emitted by the application-wide target.

export type RecoveredObjectBufferProperty =
  | { readonly kind: "accessor"; readonly key: RecoveredExpressionV1 }
  | { readonly kind: "value"; readonly key: RecoveredExpressionV1; readonly value: RecoveredExpressionV1 }
  | { readonly kind: "method" | "getter" | "setter"; readonly key: RecoveredExpressionV1;
      readonly name: string; readonly rawFunctionEntityKey: string; readonly length: number };

export type RecoveredExpressionV1 =
  | { readonly kind: "intrinsic-import-read"; readonly intrinsic: "module-runtime";
      readonly bindingName: string; readonly lazy: boolean; readonly checkName?: string | null }
  | { readonly kind: "intrinsic-object-buffer"; readonly intrinsic: "class-runtime";
      readonly properties: readonly RecoveredObjectBufferProperty[] }
  | { readonly kind: "intrinsic-rest-arguments"; readonly intrinsic: "rest-arguments"; readonly start: number;
      readonly declaredValues: readonly RecoveredExpressionV1[] }
  | { readonly kind: "intrinsic-rest-array-copy"; readonly intrinsic: "rest-arguments";
      readonly source: RecoveredExpressionV1; readonly destination: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-array-spread"; readonly intrinsic: "rest-arguments";
      readonly source: RecoveredExpressionV1; readonly destination: RecoveredExpressionV1;
      readonly index: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-dynamic-import"; readonly intrinsic: "module-runtime";
      readonly moduleName: string; readonly specifier: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-module-namespace"; readonly intrinsic: "module-runtime";
      readonly moduleName: string; readonly moduleRequest: string }
  | { readonly kind: "intrinsic-super-spread"; readonly intrinsic: "class-runtime";
      readonly functionObject: RecoveredExpressionV1; readonly newTarget: RecoveredExpressionV1;
      readonly argumentsList: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-define-field"; readonly intrinsic: "define-own";
      readonly receiver: RecoveredExpressionV1; readonly property: RecoveredExpressionV1;
      readonly value: RecoveredExpressionV1 }
  | { readonly kind: "identifier"; readonly name: string; readonly bindingId?: string; readonly cellId?: string }
  | { readonly kind: "this" }
  | { readonly kind: "numeric-literal"; readonly text: string }
  | { readonly kind: "number-property"; readonly name: "NaN" | "POSITIVE_INFINITY" | "NEGATIVE_INFINITY" }
  | { readonly kind: "string-literal"; readonly value: string }
  | { readonly kind: "boolean-literal"; readonly value: boolean }
  | { readonly kind: "null-literal" }
  | { readonly kind: "undefined" }
  | { readonly kind: "global-object" }
  | { readonly kind: "hole" }
  | { readonly kind: "array-literal"; readonly elements: readonly RecoveredExpressionV1[] }
  | { readonly kind: "object-literal"; readonly properties: readonly {
      readonly key: RecoveredExpressionV1; readonly value: RecoveredExpressionV1 }[] }
  | { readonly kind: "binary"; readonly operator: RecoveredBinaryOperator;
      readonly left: RecoveredExpressionV1; readonly right: RecoveredExpressionV1 }
  | { readonly kind: "unary"; readonly operator: RecoveredUnaryOperator; readonly operand: RecoveredExpressionV1 }
  | { readonly kind: "member"; readonly object: RecoveredExpressionV1; readonly property: RecoveredExpressionV1 }
  | { readonly kind: "assignment"; readonly target: RecoveredExpressionV1; readonly value: RecoveredExpressionV1 }
  | { readonly kind: "call"; readonly callee: RecoveredExpressionV1;
      readonly arguments: readonly RecoveredExpressionV1[] }
  | { readonly kind: "method-call"; readonly receiver: RecoveredExpressionV1; readonly property: string;
      readonly arguments: readonly RecoveredExpressionV1[] }
  | { readonly kind: "intrinsic-call"; readonly intrinsic: "call"; readonly callee: RecoveredExpressionV1;
      readonly receiver: RecoveredExpressionV1; readonly arguments: readonly RecoveredExpressionV1[] }
  | { readonly kind: "intrinsic-apply"; readonly intrinsic: "apply"; readonly callee: RecoveredExpressionV1;
      readonly receiver: RecoveredExpressionV1; readonly argumentsList: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-load-global"; readonly intrinsic: "load-global"; readonly name: string }
  | { readonly kind: "intrinsic-construct"; readonly intrinsic: "construct";
      readonly constructor: RecoveredExpressionV1; readonly arguments: readonly RecoveredExpressionV1[] }
  | { readonly kind: "intrinsic-construct-apply"; readonly intrinsic: "construct";
      readonly constructor: RecoveredExpressionV1; readonly argumentsList: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-define-own"; readonly intrinsic: "define-own";
      readonly receiver: RecoveredExpressionV1; readonly property: RecoveredExpressionV1;
      readonly value: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-get-iterator"; readonly intrinsic: "get-iterator";
      readonly iterable: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-assert-object"; readonly intrinsic: "assert-object";
      readonly value: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-lexical-load"; readonly intrinsic: "lexical-runtime";
      readonly environmentLevel: number; readonly slot: number }
  | { readonly kind: "intrinsic-lexical-store"; readonly intrinsic: "lexical-runtime";
      readonly environmentLevel: number; readonly slot: number; readonly value: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-defined-lexical"; readonly intrinsic: "lexical-runtime";
      readonly value: RecoveredExpressionV1; readonly name: string | null }
  | { readonly kind: "intrinsic-create-closure"; readonly intrinsic: "create-closure";
      readonly rawFunctionEntityKey: string; readonly name: string; readonly length: number }
  | { readonly kind: "intrinsic-create-method"; readonly intrinsic: "class-runtime";
      readonly rawFunctionEntityKey: string; readonly name: string; readonly length: number;
      readonly homeObject: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-create-class"; readonly intrinsic: "class-runtime";
      readonly rawConstructorEntityKey: string; readonly name: string; readonly length: number;
      readonly baseClass: RecoveredExpressionV1; readonly methods: readonly {
        readonly name: string; readonly kind: "method" | "getter" | "setter";
        readonly rawFunctionEntityKey: string; readonly length: number; readonly static: boolean }[] }
  | { readonly kind: "intrinsic-define-accessor"; readonly intrinsic: "class-runtime";
      readonly receiver: RecoveredExpressionV1; readonly property: RecoveredExpressionV1;
      readonly getter: RecoveredExpressionV1; readonly setter: RecoveredExpressionV1;
      readonly setName: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-super-call"; readonly intrinsic: "class-runtime";
      readonly functionObject: RecoveredExpressionV1; readonly newTarget: RecoveredExpressionV1;
      readonly arguments: readonly RecoveredExpressionV1[] }
  | { readonly kind: "intrinsic-super-forward-all"; readonly intrinsic: "class-runtime";
      readonly functionObject: RecoveredExpressionV1; readonly newTarget: RecoveredExpressionV1;
      readonly argumentsList: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-super-get"; readonly intrinsic: "class-runtime";
      readonly functionObject: RecoveredExpressionV1; readonly receiver: RecoveredExpressionV1;
      readonly property: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-super-set"; readonly intrinsic: "class-runtime";
      readonly functionObject: RecoveredExpressionV1; readonly receiver: RecoveredExpressionV1;
      readonly property: RecoveredExpressionV1; readonly value: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-super-correct-call"; readonly intrinsic: "class-runtime";
      readonly value: RecoveredExpressionV1; readonly mode: 0 | 1 }
  | { readonly kind: "intrinsic-local-module-load"; readonly intrinsic: "module-runtime";
      readonly moduleName: string; readonly slot: number }
  | { readonly kind: "intrinsic-local-module-store"; readonly intrinsic: "module-runtime";
      readonly moduleName: string; readonly slot: number; readonly value: RecoveredExpressionV1 }
  | { readonly kind: "intrinsic-external-module-load"; readonly intrinsic: "module-runtime";
      readonly moduleName: string; readonly slot: number; readonly lazy: boolean };

export type RecoveredStatementV1 =
  | { readonly kind: "expression"; readonly sourceOperationIds: readonly string[]; readonly expression: RecoveredExpressionV1 }
  | { readonly kind: "return"; readonly sourceOperationIds: readonly string[]; readonly value: RecoveredExpressionV1 | null }
  | { readonly kind: "throw"; readonly sourceOperationIds: readonly string[]; readonly value: RecoveredExpressionV1 };

export interface RecoveredFunctionV1 {
  readonly functionId: string;
  readonly status: "recovered" | "unsupported";
  readonly reasons: readonly string[];
  readonly body: readonly RecoveredStatementV1[];
}

/** Serializable boundary between semantic recovery and target-language printing. */
export interface RecoveredSourceV1 {
  readonly schemaVersion: 1;
  readonly kind: "recovered-source";
  readonly canonicalization: "canonical-json-v1";
  readonly recoveredSourceId: string;
  readonly sirId: string;
  readonly astId: string;
  readonly status: "complete" | "partial" | "none";
  readonly functions: readonly RecoveredFunctionV1[];
}
