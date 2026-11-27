import { createImportReadRuntimeHelper, createJavaScriptApplicationAst, JavaScriptSourceOrigins, inspectJavaScriptSyntax, printJavaScriptApplication,
  type JavaScriptApplicationUnit, type JavaScriptApplicationFunctionResult, type SourcePoint } from "@arkreverse/printer";
import * as ts from "typescript";
import { BINDING_ENGINE, recoverBindingFacts, planUnitCreations, planRuntimeEnvironments, type BindingFacts, type RecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { readableSourceMetadata, renderReadableSource, sourceUnitFile, applySourceMemberEvidence, type SourceUnit,
  type ReadableAstResult, type ReadableBindingIdentity, type ReadableSourceMetadata, type ReadableFunctionScope, type DirectReadableInput } from "@arkreverse/source";

/** The readable result is emitted directly from the transient application AST. */
export function generateReadableUnit(units: readonly JavaScriptApplicationUnit[], context: RecoveryContextV1,
                                     unit: SourceUnit, names: ReadonlyMap<string, string>,
                                     engine: "semantic" | "legacy" = "semantic",
                                     observeBindings?: (facts: BindingFacts | undefined) => void) {
  const baseFile = sourceUnitFile(unit);
  const module = context.modules.find(module => module.moduleName === unit.moduleName);
  const file = applySourceMemberEvidence({ ...baseFile, ...(module ? { imports: module.imports, exports: module.exports,
    ...(module.moduleRequests ? { moduleRequests: module.moduleRequests } : {}) } : {}) }, context);
  const reserved = new Set([...names.values(),
    ...unit.classes.map(item => item.displayName), ...unit.functions.map(item => item.displayName),
    ...unit.internalFunctions.map(item => item.displayName)]);
  let facts = engine === "semantic" ? recoverBindingFacts(units.map(unit => unit.program), context, reserved, undefined, { readable: true }) : undefined;
  const options = { moduleNames: [unit.moduleName], nameOverlays: names, ...(facts ? { bindingFacts: facts } : {}) };
  let functions: readonly JavaScriptApplicationFunctionResult[];
  let rendered: ReadableAstResult;
  let fallbackReason: string | null = null;
  let organization: { strategy: string; reasons: readonly string[]; directCreations: number; scopeHelperInference: boolean } | undefined;
  const retainedCreationKeys = new Set<string>();
  const retainedSites = new Set<string>();
  let latestEmissionFacts: BindingFacts | undefined;
  if (facts) {
    const build = (): { functions: readonly JavaScriptApplicationFunctionResult[]; rendered: ReadableAstResult } => {
      const sourceOrigins = new JavaScriptSourceOrigins();
      const rawPlan = planUnitCreations(units.map(unit => unit.program), context, facts!, new Set(file.classes.map(cls => cls.constructor.id)));
      const plan = !retainedCreationKeys.size ? rawPlan : {
        ...rawPlan,
        events: rawPlan.events.map(e => retainedCreationKeys.has(e.targetKey) ? { ...e, mode: 'retain' as const } : e),
        declarations: rawPlan.declarations.filter(d => !retainedCreationKeys.has(d.targetKey)),
        initializedDeclarationSlots: new Set([...rawPlan.initializedDeclarationSlots ?? []].filter(slot =>
          !retainedCreationKeys.has(rawPlan.moduleDeclarationSlots.get(slot)!))),
        nested: rawPlan.nested.filter(n => !retainedCreationKeys.has(n.targetKey)),
      };
      const emissionFacts = planRuntimeEnvironments(units.map(unit => unit.program), context, facts!, plan);
      latestEmissionFacts = emissionFacts;
      const runtimeEnvironment = [...emissionFacts.functions.values()].some(fn => fn.runtimeEnvironmentRequired);
      const holeCheckedCells = new Set<string>();
      for (const u of units) for (const fn of u.program.functions) {
        const fnPlan = emissionFacts.functions.get(fn.functionId);
        if (!fnPlan) continue;
        const defs = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
        const resolve = (id: string | undefined, seen = new Set<string>()): typeof fn.operations[number] | undefined => {
          if (!id || seen.has(id)) return;
          seen.add(id);
          const op = defs.get(id);
          return op?.kind === "Core.Move" ? resolve(op.operandValueIds[0], seen) : op;
        };
        for (const op of fn.operations) {
          if (op.kind !== 'Guard.DefinedLexical' || fnPlan.initializedGuards.has(op.operationId)) continue;
          const idx = op.operandRoles.indexOf('value');
          const load = idx < 0 ? undefined : resolve(op.operandValueIds[idx]);
          const read = load && fnPlan.reads.get(load.operationId);
          const cellId = read?.kind === 'identifier' ? read.cellId : undefined;
          if (cellId) holeCheckedCells.add(cellId);
        }
      }
      const cellAliases = new Map<string, string>();
      if (emissionFacts.aliasedCells?.size) {
        for (const cell of facts!.cells) {
          const targetKey = emissionFacts.aliasedCells.get(cell.cellId);
          if (targetKey) cellAliases.set(cell.name, targetKey);
        }
      }
      const moduleVariables = [
        ...(runtimeEnvironment ? [ts.factory.createVariableDeclaration('__ark_moduleEnvironment', undefined, undefined, ts.factory.createNull())] : []),
        ...facts!.cells.filter(cell => cell.module && !emissionFacts.aliasedCells?.has(cell.cellId)).map(cell =>
          ts.factory.createVariableDeclaration(cell.name, undefined, undefined,
            holeCheckedCells.has(cell.cellId) ? ts.factory.createIdentifier('__ark_hole') : undefined)),
      ];
      const nodes = new WeakMap<ts.Node, { targetKey: string; kind: 'class' | 'function' | 'method' }>();
      const memberArities = new Map<string, number>(plan.memberArities ?? []);
      const moduleInitDeclarationTargets = new Map<string, string>();
      for (const [targetKey, opIds] of plan.elidedModuleInitByTargetKey ?? []) {
        if (!retainedCreationKeys.has(targetKey)) {
          for (const opId of opIds) moduleInitDeclarationTargets.set(opId, targetKey);
        }
      }
      let serial = 0;
      const creationExpression: import("@arkreverse/printer").JavaScriptApplicationOptions['creationExpression'] = (ownerKey, expression, baseClass) => {
        const targetKey = expression.kind === 'intrinsic-create-class' ? expression.rawConstructorEntityKey : expression.rawFunctionEntityKey;
        const kind = expression.kind === 'intrinsic-create-class' ? 'class' : expression.kind === 'intrinsic-create-method' ? 'method' : 'function';
        if (expression.kind === 'intrinsic-create-class') {
          memberArities.set(targetKey, expression.length);
          for (const method of expression.methods) memberArities.set(method.rawFunctionEntityKey, method.length);
        } else if (expression.kind === 'intrinsic-create-method') memberArities.set(targetKey, expression.length);
        if (!plan.events.some(e => e.ownerKey === ownerKey && e.targetKey === targetKey && e.kind === kind))
          return; // Missing target evidence keeps the original runtime creation locally.
        if (plan.events.some(e => e.ownerKey === ownerKey && e.targetKey === targetKey && e.kind === kind && e.mode === 'retain')) return;
        const name = ts.factory.createIdentifier('__ark_creation_' + serial++);
        const node = baseClass ? ts.factory.createCallExpression(name, undefined, [baseClass]) : name;
        nodes.set(node, { targetKey, kind }); return node;
      };
      const direct = plan.strategy === 'creation-plan';
      const built = createJavaScriptApplicationAst(units, context, { ...options, bindingFacts: emissionFacts, sourceOrigins,
        ...(direct ? { functionBodiesOnly: true, creationExpression, structuredMemberOperationIds: plan.memberOperationIds,
          ...(moduleInitDeclarationTargets.size ? { moduleInitDeclarationTargets } : {}) } : {}) });
      let input: DirectReadableInput | undefined;
      if (direct) {
        const nestedKeys = new Set(plan.nested.map(n => n.targetKey));
        const scopes = new Map<string, ReadableFunctionScope>();
        for (const fn of context.functions) {
          const sites = plan.events.filter(e => e.targetKey === fn.rawEntityKey);
          scopes.set(fn.rawEntityKey, { entityKey: fn.rawEntityKey,
            parentEntityKey: sites.length === 1 ? sites[0]!.ownerKey : null,
            placement: nestedKeys.has(fn.rawEntityKey) ? 'nested' : 'independent', captures: [], reasons: [],
            creationSites: sites.map(e => ({ ownerEntityKey: e.ownerKey, offset: e.order, offsetKind: 'ast-order' as const,
              environmentId: null, kind: e.kind })) });
        }
        const bindingIdentities = new Map<string, ReadableBindingIdentity>();
        for (const imp of facts!.imports.bindings) {
          if (imp.owner !== unit.moduleName) continue;
          bindingIdentities.set(imp.name, {
            name: imp.name,
            kind: "external-import",
            liveBinding: true,
            readonly: true,
            hasTdz: true,
            hoisted: false,
            slotIndex: imp.slot,
          });
        }
        const classKeys = new Set(file.classes.map(cls => cls.constructor.id));
        const displayNameByKey = new Map<string, string>([
          ...file.classes.map(cls => [cls.constructor.id, names.get(cls.constructor.id) ?? cls.name] as const),
          ...file.functions.map(fn => [fn.id, names.get(fn.id) ?? fn.displayName] as const),
          ...file.internalFunctions.map(fn => [fn.id, names.get(fn.id) ?? fn.displayName] as const),
        ]);
        for (const decl of plan.declarations) {
          const declName = displayNameByKey.get(decl.targetKey);
          if (!declName) continue;
          const isClass = classKeys.has(decl.targetKey);
          bindingIdentities.set(declName, {
            name: declName,
            kind: isClass ? "tdz-class" : "hoisted-function",
            liveBinding: true,
            readonly: false,
            hasTdz: isClass,
            hoisted: !isClass,
            entityKey: decl.targetKey,
          });
        }
        for (const cell of facts!.cells) {
          if (emissionFacts.aliasedCells?.has(cell.cellId)) continue;
          const hasHoleCheck = holeCheckedCells.has(cell.cellId);
          bindingIdentities.set(cell.name, {
            name: cell.name,
            kind: "captured-cell",
            liveBinding: true,
            readonly: false,
            hasTdz: hasHoleCheck,
            hoisted: false,
            initializedBeforeEntry: cell.module && !hasHoleCheck,
          });
        }
        input = { bodies: built.bodies, initializers: new Set(plan.initializers),
          bindingIdentities,
          nativeCells: facts!.cells.filter(cell => !emissionFacts.aliasedCells?.has(cell.cellId)),
          moduleDeclarationSlots: plan.moduleDeclarationSlots, localClassBases: plan.localClassBases,
          ...(plan.initializedDeclarationSlots ? { initializedDeclarationSlots: plan.initializedDeclarationSlots } : {}),
          ...(cellAliases.size ? { cellAliases } : {}),
          ...(plan.moduleValueSlots?.size ? { moduleValueSlots: plan.moduleValueSlots } : {}),
          ...(plan.structuredStaticInitializerKeys?.size ? { structuredStaticInitializerKeys: plan.structuredStaticInitializerKeys } : {}),
          classExpressions: new Set(plan.events.filter(e => e.mode === 'class-expression').map(e => e.targetKey)),
          memberArities,
          derivedClasses: new Map(plan.events.filter(event => event.kind === 'class').map(event => [event.targetKey, event.derived!])),
          nativeEnvironments: true,
          importBindings: facts!.imports.bindings.filter(binding => binding.owner === unit.moduleName),
          declarationOrder: plan.declarations.map(d => d.targetKey), scopes, nestedKeys,
          headerStatements: [...importHeaders(facts!), ...(moduleVariables.length ? [ts.factory.createVariableStatement(undefined,
            ts.factory.createVariableDeclarationList(moduleVariables, ts.NodeFlags.Let))] : [])],
          moduleClasses: new Set(plan.events.filter(e => e.kind === 'class' && e.mode === 'reference').map(e => e.targetKey)),
          creation(node) {
            let current = node; const seen = new Set<ts.Node>();
            while (!seen.has(current)) { seen.add(current); const value = nodes.get(current); if (value) return value;
              const original = ts.getOriginalNode(current); if (original === current) break; current = original; }
            return;
          } };
      }
      organization = { strategy: direct ? 'creation-plan' : 'legacy',
        reasons: plan.reasons,
        directCreations: serial, scopeHelperInference: !direct };
      try {
        return { functions: built.functions, rendered: renderReadableSource(file, built.sourceFile, names, [], sourceOrigins, input) };
      } catch (error) {
        if (!direct) throw error;
        // Unsupported placement must retain the existing readable result, not
        // fail an otherwise valid source unit or claim the direct consumer ran.
        fallbackReason = 'CREATION_PLAN_CONSUMER_RETAINED';
        const legacy = printJavaScriptApplication(units, context, { moduleNames: [unit.moduleName], nameOverlays: names });
        return { functions: legacy.functions, rendered: renderReadableSource(file, legacy.text, names) };
      }
    };
    ({ functions, rendered } = build());
    while (!fallbackReason) {
      const retained = unplacedCaptureSites(latestEmissionFacts ?? facts, rendered, units);
      if (!retained.size) break;
      // The bridge keeps one storage even when a runtime-only child cannot see
      // its owner's native declaration. Each retry removes actual native uses,
      // so placement reaches a finite fixed point without abandoning the unit.
      const next = retainUnplacedReads(facts, retained);
      const uses = (value: BindingFacts) => [...value.functions.values()].reduce((count, fn) => count + fn.reads.size + fn.writes.size, 0);
      if (uses(next) >= uses(facts)) {
        const cellById = new Map(facts.cells.map(c => [c.cellId, c]));
        let addedSite = false;
        for (const item of retained) {
          const cellId = item.split('\0')[1];
          const siteId = cellId && cellById.get(cellId)?.siteId;
          if (siteId && !retainedSites.has(siteId)) { retainedSites.add(siteId); addedSite = true; }
        }
        if (addedSite) {
          facts = recoverBindingFacts(units.map(u => u.program), context, reserved, retainedSites, { readable: true });
          ({ functions, rendered } = build());
          continue;
        }
        fallbackReason = "CAPTURE_PLACEMENT_UNPROVEN";
        break;
      }
      facts = next;
      ({ functions, rendered } = build());
    }
    const findMissingBodies = () => functions.filter(fn => fn.status === "emitted" &&
      (!fn.rawFunctionEntityKey || (!rendered.functionRanges.has(fn.rawFunctionEntityKey) && !rendered.omittedEntityKeys?.has(fn.rawFunctionEntityKey))));
    if (inspectJavaScriptSyntax(rendered.text, { module: true, parsed: rendered.parsed }).length)
      fallbackReason = "READABLE_AST_INVALID";
    if (!fallbackReason) {
      const missingBodies = findMissingBodies();
      if (missingBodies.length > 0) {
        const missingKeys = new Set(missingBodies.flatMap(fn => fn.rawFunctionEntityKey ? [fn.rawFunctionEntityKey] : []));
        if (missingKeys.size > 0 && [...missingKeys].some(k => !retainedCreationKeys.has(k))) {
          missingKeys.forEach(k => retainedCreationKeys.add(k));
          ({ functions, rendered } = build());
        }
        if (inspectJavaScriptSyntax(rendered.text, { module: true, parsed: rendered.parsed }).length)
          fallbackReason = "READABLE_AST_INVALID";
        else if (findMissingBodies().length > 0)
          fallbackReason = "READABLE_BODY_MISSING";
      }
    }
  } else {
    const printed = printJavaScriptApplication(units, context, options);
    functions = printed.functions;
    rendered = renderReadableSource(file, printed.text, names);
  }
  if (fallbackReason) {
    organization = { strategy: 'legacy', reasons: [fallbackReason], directCreations: 0, scopeHelperInference: true };
    const printed = printJavaScriptApplication(units, context, { moduleNames: [unit.moduleName], nameOverlays: names });
    functions = printed.functions;
    rendered = renderReadableSource(file, printed.text, names);
  }
  if (facts && !fallbackReason) {
    const captures = new Map<string, { environmentId: string; slot: number; binding: string; access: "read" | "write" }[]>();
    for (const unit of units) for (const fn of unit.program.functions) {
      if (!fn.rawFunctionEntityKey) continue;
      const plan = facts.functions.get(fn.functionId)!;
      const entries = plan.environment.accesses.flatMap(access => {
        const cell = facts.cells.find(cell => cell.siteId === access.siteId && cell.slot === access.slot);
        return cell ? [{ environmentId: cell.siteId, slot: cell.slot, binding: cell.name, access: access.kind === "load" ?
          "read" as const : "write" as const }] : [];
      });
      captures.set(fn.rawFunctionEntityKey, entries);
    }
    rendered = { ...rendered, scopes: rendered.scopes.map(scope => ({ ...scope,
      captures: [...scope.captures, ...captures.get(scope.entityKey) ?? []] })) };
  }
  const keys = new Map(units.flatMap(unit => unit.program.functions.map(fn => [fn.functionId, fn.rawFunctionEntityKey] as const)));
  observeBindings?.(facts && !fallbackReason ? facts : undefined);
  const diagnostics = facts?.diagnostics.map(item => ({ code: item.code,
    functionEntityKey: keys.get(item.functionId) ?? null, operationId: item.operationId })) ?? [];
  if (fallbackReason) diagnostics.push({ code: fallbackReason, functionEntityKey: null, operationId: null });
  const unique = new Map(diagnostics.map(item => [`${item.code}:${item.functionEntityKey}`, item]));
  const metadata: ReadableSourceMetadata = { ...readableSourceMetadata(rendered),
    ...(facts && !fallbackReason ? { importBindings: facts.imports.bindings, importEvents: facts.imports.events,
      importRecovery: importRecoveryStats(facts) } : {}),
    ...(organization ? { organization } : {}),
    bindingDiagnostics: [...unique.values()].slice(0, 100) };
  const operationById = new Map(units.flatMap(unit => unit.program.functions.flatMap(fn => fn.operations.map(op => [op.operationId, op] as const))));
  const rangesByFunction = new Map<string, NonNullable<ReadableAstResult['operationRanges']>[number][]>();
  for (const range of rendered.operationRanges ?? []) rangesByFunction.set(range.functionEntityKey,
    [...rangesByFunction.get(range.functionEntityKey) ?? [], range]);
  const starts = [0];
  for (let i = 0; i < rendered.text.length; i++) if (rendered.text.charCodeAt(i) === 10) starts.push(i + 1);
  const at = (offset: number) => point(starts, offset);
  const emitted = functions.map(fn => {
    const range = fn.rawFunctionEntityKey && rendered.functionRanges.get(fn.rawFunctionEntityKey);
    const isOmitted = !!fn.rawFunctionEntityKey && !!rendered.omittedEntityKeys?.has(fn.rawFunctionEntityKey);
    const spans = new Map<string, { start: number; end: number; declaration?: boolean }[]>();
    for (const item of rangesByFunction.get(fn.rawFunctionEntityKey ?? '') ?? []) {
      if (!item.declaration && !isOmitted && (!range || item.start < range.start || item.end > range.end)) continue;
      for (const id of item.operationIds) {
        if (!fn.representedOperationIds.includes(id)) continue;
        const before = spans.get(id) ?? [];
        if (before.some(other => other.start >= item.start && other.end <= item.end)) continue;
        spans.set(id, [...before.filter(other => !(other.start <= item.start && other.end >= item.end)), item]);
      }
    }
    const operationSpans = [...spans].flatMap(([id, items]) => items.map(item => ({
      spanId: `readable:${fn.functionId}:${id}:${item.start}:${item.end}`, kind: 'operation' as const,
      sourceEntityId: id, parentSpanId: item.declaration || isOmitted ? null : `readable:${fn.functionId}`,
      originSetIds: operationById.get(id)?.originSetIds ?? [],
      textHash: canonicalHash(rendered.text.slice(item.start, item.end)), start: at(item.start), end: at(item.end),
    })));
    return { ...fn, ...(fn.status === "emitted" && !range && !isOmitted ? { status: "unsupported" as const,
      reasons: [...fn.reasons, "Readable function body could not be located"] } : {}), functionSpan: range ? {
      spanId: `readable:${fn.functionId}`, kind: "function" as const, sourceEntityId: fn.functionId, parentSpanId: null,
      originSetIds: [], textHash: canonicalHash(rendered.text.slice(range.start, range.end)),
      start: at(range.start), end: at(range.end),
    } : null, operationSpans };
  });
  const syntaxErrors = inspectJavaScriptSyntax(rendered.text, { module: true, parsed: rendered.parsed });
  return { text: rendered.text, functions: emitted, readableSource: metadata,
    coverage: { operations: units.reduce((n, unit) => n + unit.program.coverage.operations, 0),
      representedOperations: emitted.reduce((n, fn) => n + fn.representedOperationIds.length, 0) },
    syntax: { status: syntaxErrors.length ? "invalid" as const : "valid" as const, diagnostics: syntaxErrors },
    generation: {
      engine: facts && !fallbackReason ? BINDING_ENGINE : "legacy-readable-v1",
      mode: engine === "legacy" ? "explicit-legacy" as const : fallbackReason ? "auto-fallback" as const : "semantic" as const,
      fallbackReason,
      localRetentions: emitted.reduce((n, fn) => n + (fn.controlFlow?.localDispatchers ?? 0) + (fn.controlFlow?.strategy === "dispatcher" ? 1 : 0), 0) +
        (organization?.reasons.length ?? 0),
      resolvedReads: facts && !fallbackReason ? [...facts.functions.values()].reduce((n, fn) => n + fn.reads.size, 0) : 0,
      resolvedGuards: facts && !fallbackReason ? [...facts.functions.values()].reduce((n, fn) => n + fn.initializedGuards.size, 0) -
        facts.imports.events.filter(e => e.fusedCheck).length : 0,
    } };
}

function importRecoveryStats(facts: BindingFacts) {
  const checks = new Set(facts.imports.events.flatMap(e => e.checkOperationIds));
  const fused = new Set(facts.imports.events.filter(e => e.fusedCheck).flatMap(e => e.checkOperationId ?? []));
  const removed = new Set([...facts.functions.values()].flatMap(fn => [...fn.initializedGuards]).filter(id => !fused.has(id)));
  return { nativeReads: facts.imports.events.filter(e => e.representation === 'native').length,
    removedChecks: [...checks].filter(id => removed.has(id)).length,
    lazyReads: facts.imports.events.filter(e => e.lazy).length,
    compactReads: facts.imports.events.filter(e => e.representation === 'deferred').length,
    retainedChecks: [...checks].filter(id => !removed.has(id)).length,
    unobservedBindings: facts.imports.bindings.filter(b => b.declaration === 'unobserved').length };
}

function importHeaders(facts: BindingFacts): ts.Statement[] {
  const f = ts.factory;
  const deferredIds = new Set(facts.imports.events.filter(e => e.representation === 'deferred').map(e => e.bindingId));
  const deferred = facts.imports.bindings.filter(binding => deferredIds.has(binding.bindingId));
  if (!deferred.length) return [];
  return [createImportReadRuntimeHelper(), ...deferred.map(binding => f.createVariableStatement(undefined, f.createVariableDeclarationList([
    f.createVariableDeclaration(binding.descriptorName ?? binding.name, undefined, undefined, f.createObjectLiteralExpression([
      f.createPropertyAssignment('owner', f.createStringLiteral(binding.owner)), f.createPropertyAssignment('slot', f.createNumericLiteral(binding.slot)),
      f.createPropertyAssignment('request', f.createStringLiteral(binding.request)), f.createPropertyAssignment('export', f.createStringLiteral(binding.importedName)),
    ], false)),
  ], ts.NodeFlags.Const)))];
}

function point(starts: readonly number[], offset: number): SourcePoint {
  let low = 0, high = starts.length;
  while (low + 1 < high) { const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= offset) low = middle; else high = middle; }
  return { offset, line: low + 1, column: offset - starts[low]! };
}

function unplacedCaptureSites(facts: BindingFacts, rendered: ReadableAstResult, units: readonly JavaScriptApplicationUnit[]): Set<string> {
  const keys = new Map(units.flatMap(unit => unit.program.functions.map(fn => [fn.functionId, fn.rawFunctionEntityKey] as const)));
  const scopes = new Map(rendered.scopes.map(scope => [scope.entityKey, scope]));
  const cells = new Map(facts.cells.map(cell => [cell.cellId, cell]));
  const unplaced = new Set<string>();
  for (const item of rendered.unboundNativeCells ?? []) {
    const id = [...keys].find(([, key]) => key === item.entityKey)?.[0];
    if (id) unplaced.add(`${id}\0${item.cellId}`);
  }
  for (const plan of facts.functions.values()) for (const cellId of new Set([
    ...[...plan.reads.values()].flatMap(read => read.kind === "identifier" && read.cellId ? [read.cellId] : []),
    ...[...plan.writes.values()].map(cell => cell.cellId),
  ])) {
    const cell = cells.get(cellId)!;
    if (cell.module) continue;
    let key = keys.get(plan.functionId);
    const owner = keys.get(cell.ownerFunctionId), seen = new Set<string>();
    while (key && key !== owner && !seen.has(key)) {
      seen.add(key);
      const scope = scopes.get(key);
      key = scope?.placement === "nested" ? scope.parentEntityKey : null;
    }
    if (!key || key !== owner) unplaced.add(`${plan.functionId}\0${cell.cellId}`);
  }
  return unplaced;
}

function retainUnplacedReads(facts: BindingFacts, retained: ReadonlySet<string>): BindingFacts {
  return { ...facts, functions: new Map([...facts.functions].map(([id, plan]) => [id, { ...plan,
    reads: new Map([...plan.reads].filter(([, read]) => read.kind !== 'identifier' || !read.cellId || !retained.has(`${id}\0${read.cellId}`))),
    writes: new Map([...plan.writes].filter(([, cell]) => !retained.has(`${id}\0${cell.cellId}`))),
  }])) };
}
