import { canonicalHash } from "@arkreverse/sir";
import type { RecoveredExpressionV1, RecoveredSourceV1 } from "./model.js";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

export function validateRecoveredExpressionV1(expression: RecoveredExpressionV1): readonly string[] {
  const errors: string[] = [];
  visit(expression, errors, "expression");
  return [...new Set(errors)];
}

export function validateRecoveredSourceV1(source: RecoveredSourceV1): readonly string[] {
  const errors: string[] = [];
  if (source.schemaVersion !== 1 || source.kind !== "recovered-source" ||
      source.canonicalization !== "canonical-json-v1") errors.push("Recovered source envelope is invalid");
  const { recoveredSourceId: _id, ...unsigned } = source;
  if (source.recoveredSourceId !== canonicalHash(unsigned)) errors.push("Recovered source ID does not match canonical content");
  if (new Set(source.functions.map((item) => item.functionId)).size !== source.functions.length) {
    errors.push("Recovered function IDs are not unique");
  }
  for (const fn of source.functions) {
    if ((fn.status === "recovered" && fn.reasons.length !== 0) ||
        (fn.status === "unsupported" && (fn.reasons.length === 0 || fn.body.length !== 0))) {
      errors.push(`Recovered function ${fn.functionId} has inconsistent status`);
    }
    for (const statement of fn.body) {
      if (statement.sourceOperationIds.length === 0) errors.push(`Recovered function ${fn.functionId} has an unowned statement`);
      if (statement.kind === "expression") errors.push(...validateRecoveredExpressionV1(statement.expression));
      else if (statement.kind === "throw") errors.push(...validateRecoveredExpressionV1(statement.value));
      else if (statement.value !== null) errors.push(...validateRecoveredExpressionV1(statement.value));
    }
  }
  const recovered = source.functions.filter((item) => item.status === "recovered").length;
  const expected = recovered === 0 ? "none" : recovered === source.functions.length ? "complete" : "partial";
  if (source.status !== expected) errors.push("Recovered source status differs from function results");
  return [...new Set(errors)];
}

function visit(expression: RecoveredExpressionV1, errors: string[], path: string): void {
  if (expression.kind === "intrinsic-object-buffer") {
    for (const property of expression.properties) {
      visit(property.key, errors, `${path}.key`);
      if (property.kind === "value") visit(property.value, errors, `${path}.value`);
      else if (property.kind !== "accessor" && (!nonnegative(property.length) || property.rawFunctionEntityKey.length === 0))
        errors.push(`${path} has invalid object method metadata`);
    }
    return;
  }
  if (expression.kind === "intrinsic-rest-arguments") {
    if (!nonnegative(expression.start)) errors.push(`${path} has an invalid rest argument index`);
    expression.declaredValues.forEach((value,index) => visit(value, errors, `${path}.declaredValues[${index}]`));
    return;
  }
  if (expression.kind === "intrinsic-rest-array-copy") {
    visit(expression.source, errors, `${path}.source`); visit(expression.destination, errors, `${path}.destination`);
    return;
  }
  if (expression.kind === "intrinsic-array-spread") {
    visit(expression.source, errors, `${path}.source`);
    visit(expression.destination, errors, `${path}.destination`);
    visit(expression.index, errors, `${path}.index`);
    return;
  }
  if (expression.kind === "intrinsic-dynamic-import") {
    if (expression.moduleName.length === 0) errors.push(`${path} has no importing module identity`);
    visit(expression.specifier, errors, `${path}.specifier`); return;
  }
  if (expression.kind === "intrinsic-module-namespace") {
    if (expression.moduleName.length === 0 || expression.moduleRequest.length === 0)
      errors.push(`${path} has no requested-module evidence`);
    return;
  }
  if (expression.kind === "intrinsic-super-spread") {
    visit(expression.functionObject, errors, `${path}.functionObject`);
    visit(expression.newTarget, errors, `${path}.newTarget`);
    visit(expression.argumentsList, errors, `${path}.argumentsList`); return;
  }
  if (expression.kind === "intrinsic-define-field") {
    visit(expression.receiver, errors, `${path}.receiver`); visit(expression.property, errors, `${path}.property`);
    visit(expression.value, errors, `${path}.value`); return;
  }
  if (expression.kind === "identifier") {
    if (!IDENTIFIER.test(expression.name)) errors.push(`${path} has an invalid identifier`);
  } else if (expression.kind === "numeric-literal") {
    if (!NUMBER.test(expression.text)) errors.push(`${path} has an invalid numeric literal`);
  } else if (expression.kind === "array-literal") {
    expression.elements.forEach((element, index) => visit(element, errors, `${path}.elements[${index}]`));
  } else if (expression.kind === "object-literal") {
    expression.properties.forEach((property, index) => {
      visit(property.key, errors, `${path}.properties[${index}].key`);
      visit(property.value, errors, `${path}.properties[${index}].value`);
    });
  } else if (expression.kind === "binary") {
    visit(expression.left, errors, `${path}.left`); visit(expression.right, errors, `${path}.right`);
  } else if (expression.kind === "unary") visit(expression.operand, errors, `${path}.operand`);
  else if (expression.kind === "member") {
    visit(expression.object, errors, `${path}.object`); visit(expression.property, errors, `${path}.property`);
  } else if (expression.kind === "assignment") {
    if (expression.target.kind !== "identifier" && expression.target.kind !== "member") {
      errors.push(`${path} has a non-assignable target`);
    }
    visit(expression.target, errors, `${path}.target`); visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-call") {
    visit(expression.callee, errors, `${path}.callee`); visit(expression.receiver, errors, `${path}.receiver`);
    expression.arguments.forEach((argument, index) => visit(argument, errors, `${path}.arguments[${index}]`));
  } else if (expression.kind === "intrinsic-apply") {
    visit(expression.callee, errors, `${path}.callee`); visit(expression.receiver, errors, `${path}.receiver`);
    visit(expression.argumentsList, errors, `${path}.argumentsList`);
  } else if (expression.kind === "intrinsic-construct") {
    visit(expression.constructor, errors, `${path}.constructor`);
    expression.arguments.forEach((argument, index) => visit(argument, errors, `${path}.arguments[${index}]`));
  } else if (expression.kind === "intrinsic-construct-apply") {
    visit(expression.constructor, errors, `${path}.constructor`);
    visit(expression.argumentsList, errors, `${path}.argumentsList`);
  } else if (expression.kind === "intrinsic-define-own") {
    visit(expression.receiver, errors, `${path}.receiver`); visit(expression.property, errors, `${path}.property`);
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-get-iterator") {
    visit(expression.iterable, errors, `${path}.iterable`);
  } else if (expression.kind === "intrinsic-assert-object") {
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-lexical-load") {
    if (!nonnegative(expression.environmentLevel) || !nonnegative(expression.slot))
      errors.push(`${path} has an invalid lexical address`);
  } else if (expression.kind === "intrinsic-lexical-store") {
    if (!nonnegative(expression.environmentLevel) || !nonnegative(expression.slot))
      errors.push(`${path} has an invalid lexical address`);
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-defined-lexical") {
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-create-closure") {
    if (expression.rawFunctionEntityKey.length === 0 || expression.length < 0 || !Number.isSafeInteger(expression.length))
      errors.push(`${path} has invalid closure metadata`);
  } else if (expression.kind === "intrinsic-create-method") {
    if (expression.rawFunctionEntityKey.length === 0 || expression.name.length === 0 ||
        !nonnegative(expression.length)) errors.push(`${path} has invalid method metadata`);
    visit(expression.homeObject, errors, `${path}.homeObject`);
  } else if (expression.kind === "intrinsic-create-class") {
    if (expression.rawConstructorEntityKey.length === 0 || expression.name.length === 0 ||
        !nonnegative(expression.length)) errors.push(`${path} has invalid class metadata`);
    visit(expression.baseClass, errors, `${path}.baseClass`);
    expression.methods.forEach((method, index) => {
      if (method.name.length === 0 || method.rawFunctionEntityKey.length === 0 || !nonnegative(method.length))
        errors.push(`${path}.methods[${index}] has invalid metadata`);
    });
  } else if (expression.kind === "intrinsic-define-accessor") {
    visit(expression.receiver, errors, `${path}.receiver`); visit(expression.property, errors, `${path}.property`);
    visit(expression.getter, errors, `${path}.getter`); visit(expression.setter, errors, `${path}.setter`);
    visit(expression.setName, errors, `${path}.setName`);
  } else if (expression.kind === "intrinsic-super-call") {
    visit(expression.functionObject, errors, `${path}.functionObject`);
    visit(expression.newTarget, errors, `${path}.newTarget`);
    expression.arguments.forEach((argument, index) => visit(argument, errors, `${path}.arguments[${index}]`));
  } else if (expression.kind === "intrinsic-super-forward-all") {
    visit(expression.functionObject, errors, `${path}.functionObject`);
    visit(expression.newTarget, errors, `${path}.newTarget`);
    visit(expression.argumentsList, errors, `${path}.argumentsList`);
  } else if (expression.kind === "intrinsic-super-get") {
    visit(expression.functionObject, errors, `${path}.functionObject`);
    visit(expression.receiver, errors, `${path}.receiver`);
    visit(expression.property, errors, `${path}.property`);
  } else if (expression.kind === "intrinsic-super-set") {
    visit(expression.functionObject, errors, `${path}.functionObject`);
    visit(expression.receiver, errors, `${path}.receiver`);
    visit(expression.property, errors, `${path}.property`);
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-super-correct-call") {
    if (expression.mode !== 0 && expression.mode !== 1) errors.push(`${path} has an invalid super-call check mode`);
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-local-module-load") {
    if (expression.moduleName.length === 0 || !nonnegative(expression.slot))
      errors.push(`${path} has an invalid local module address`);
  } else if (expression.kind === "intrinsic-local-module-store") {
    if (expression.moduleName.length === 0 || !nonnegative(expression.slot))
      errors.push(`${path} has an invalid local module address`);
    visit(expression.value, errors, `${path}.value`);
  } else if (expression.kind === "intrinsic-external-module-load") {
    if (expression.moduleName.length === 0 || !nonnegative(expression.slot))
      errors.push(`${path} has an invalid external module address`);
  } else if (expression.kind === "intrinsic-load-global" && expression.name.length === 0) {
    errors.push(`${path} has an empty global name`);
  }
}

function nonnegative(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
