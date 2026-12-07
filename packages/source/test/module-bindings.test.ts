import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyUnresolvedModuleRequest,
  createModuleExportOwnerResolver,
  createModuleExportResolver,
  createModuleRequestResolver,
  type ModuleBindingUnit,
} from '../src/module-bindings.js';

test('encoded bundle, normalized and relative requests match actual module records only', () => {
  const resolve = createModuleRequestResolver([
    'Lapp/phone@common/index;',
    'Lapp/phone/ets/Util;',
    'L&pkg/src/entry&1.0;',
    'L&pkg/src/sibling&1.0;',
    'L&entry/src/main/ets/DaoMain&;',
  ]);
  assert.equal(resolve('Lapp/phone/ets/Entry;', '@bundle:app/phone@common/index'), 'Lapp/phone@common/index;');
  assert.equal(resolve('Lapp/phone/ets/Entry;', '@bundle:app/phone/ets/Util'), 'Lapp/phone/ets/Util;');
  assert.equal(resolve('Lapp/phone/ets/Entry;', './Util'), 'Lapp/phone/ets/Util;');
  assert.equal(resolve('', '@normalized:N&&&pkg/src/entry&1.0'), 'L&pkg/src/entry&1.0;');
  assert.equal(resolve('', '@normalized:N&entry&&entry/src/main/ets/DaoMain&'), 'L&entry/src/main/ets/DaoMain&;');
  assert.equal(resolve('L&pkg/src/entry&1.0;', './sibling'), 'L&pkg/src/sibling&1.0;');
  assert.equal(resolve('', '@bundle:other/phone@common/index'), null);
  assert.equal(resolve('', '@ohos:app.ability.UIAbility'), null);
  assert.equal(resolve('', '@bundle:app/phone@common/missing'), null);
});

test('module export owner resolver reaches defining modules for namespace imports and non-callable exports', () => {
  const target: ModuleBindingUnit = {
    sourceUnitKey: 'unit:config',
    moduleName: 'L&pkg/Config&1.0;',
    classes: [],
    functions: [],
    internalFunctions: [],
    exports: [{ kind: 'local', exportedName: 'CONFIG_VALUE', localName: 'CONFIG_VALUE', localCellIndex: 0 }],
  };
  const barrel: ModuleBindingUnit = {
    sourceUnitKey: 'unit:barrel',
    moduleName: 'L&pkg/index&1.0;',
    classes: [],
    functions: [],
    internalFunctions: [],
    exports: [{ kind: 'indirect', exportedName: 'ConfigValue', importedName: 'CONFIG_VALUE', moduleRequest: '@normalized:N&&&pkg/Config&1.0', resolvedModuleName: null }],
  };
  const resolveOwner = createModuleExportOwnerResolver([target, barrel]);
  assert.deepEqual(resolveOwner('L&pkg/index&1.0;', 'ConfigValue'), ['unit:config']);
  assert.deepEqual(resolveOwner('L&pkg/Config&1.0;', '*'), ['unit:config']);
  assert.deepEqual(resolveOwner('L&pkg/index&1.0;', 'missing'), []);
});

test('bundle barrel re-exports reach namespace initializers with module-scoped candidate identity', () => {
  const namespace: ModuleBindingUnit = { moduleName: 'Lapp/common/Util;', classes: [], functions: [],
    internalFunctions: [{ displayName: 'Util', entityKey: 'namespace', originalName: '#&#Util' },
      { displayName: 'Util', entityKey: 'unrelated', originalName: '#nested#Util' }],
    exports: [{ kind: 'local', exportedName: 'Util', localName: 'Util', localCellIndex: 0 }] };
  const barrel: ModuleBindingUnit = { moduleName: 'Lapp/common/index;', classes: [], functions: [], internalFunctions: [],
    exports: [{ kind: 'indirect', exportedName: 'PublicUtil', importedName: 'Util', moduleRequest: '@bundle:app/common/Util', resolvedModuleName: null }] };
  const resolve = createModuleExportResolver([namespace, barrel]);
  assert.deepEqual(resolve('Lapp/common/index;', 'PublicUtil'), [{ entityKey: 'namespace', classUnitKey: null, certainty: 'candidate' }]);
  assert.deepEqual(resolve('Lapp/common/index;', 'Util'), []);
});

test('module identities follow export cells, aliases and cyclic re-exports without global name guessing', () => {
  const base: ModuleBindingUnit = { moduleName: 'base', moduleDeclarations: [{ slot: 2, rawFunctionEntityKey: 'constructor' }],
    classes: [{ displayName: 'obfuscated', classUnitKey: 'class', constructor: { entityKey: 'constructor' } }],
    functions: [], internalFunctions: [], exports: [{ kind: 'local', localName: 'PublicBase', localCellIndex: 2, exportedName: 'Base' }] };
  const bridge: ModuleBindingUnit = { moduleName: 'bridge', classes: [], functions: [], internalFunctions: [], exports: [
    { kind: 'indirect', exportedName: 'Renamed', importedName: 'Base', resolvedModuleName: 'base' },
    { kind: 'star', exportedName: '*', resolvedModuleName: 'cycle' }] };
  const cycle: ModuleBindingUnit = { moduleName: 'cycle', classes: [], functions: [], internalFunctions: [],
    exports: [{ kind: 'star', exportedName: '*', resolvedModuleName: 'bridge' }] };
  const resolve = createModuleExportResolver([base, bridge, cycle]);
  assert.deepEqual(resolve('bridge', 'Renamed'), [{ entityKey: 'constructor', classUnitKey: 'class', certainty: 'exact' }]);
  assert.deepEqual(resolve('cycle', 'missing'), []);
  assert.deepEqual(resolve('missing', 'Base'), []);
  assert.deepEqual(resolve('cycle', 'default'), []);
  const legacy = { ...base, moduleDeclarations: undefined, exports: [{ kind: 'local', exportedName: 'Base', localName: 'obfuscated' }] };
  assert.equal(createModuleExportResolver([legacy])('base', 'Base')[0]?.certainty, 'candidate');
});

test('cross-package HSP normalized and bundle requests disambiguate by bundleName and handle versionless/index forms', () => {
  const hints = [
    { moduleName: 'L&entry/src/main/ets/Main&;', bundleName: 'com.demo.app', packageModuleName: 'entry' },
    { moduleName: 'L&common/src/main/ets/utils/LogUtil&1.0.0;', bundleName: 'com.demo.app', packageModuleName: 'common' },
    { moduleName: 'L&common/src/main/ets/Index&;', bundleName: 'com.demo.app', packageModuleName: 'common' },
    { moduleName: 'L&common/src/main/ets/utils/LogUtil&2.0.0;', bundleName: 'com.other.shared', packageModuleName: 'common' },
  ];
  const resolve = createModuleRequestResolver(hints.map(h => h.moduleName), hints);

  // Empty bundleName prefers caller's same bundleName (app-internal HSP)
  assert.equal(
    resolve('L&entry/src/main/ets/Main&;', '@normalized:N&common&&common/src/main/ets/utils/LogUtil&'),
    'L&common/src/main/ets/utils/LogUtil&1.0.0;',
  );
  // Explicit external bundleName strictly selects cross-app shared HSP
  assert.equal(
    resolve('L&entry/src/main/ets/Main&;', '@normalized:N&common&com.other.shared&common/src/main/ets/utils/LogUtil&'),
    'L&common/src/main/ets/utils/LogUtil&2.0.0;',
  );
  // Legacy @bundle format maps into normalized HSP module
  assert.equal(
    resolve('L&entry/src/main/ets/Main&;', '@bundle:com.demo.app/common/ets/utils/LogUtil'),
    'L&common/src/main/ets/utils/LogUtil&1.0.0;',
  );
  // Bare HSP module import resolves to HSP Index entry
  assert.equal(
    resolve('L&entry/src/main/ets/Main&;', 'common'),
    'L&common/src/main/ets/Index&;',
  );
  // Non-existent bundle must never guess
  assert.equal(
    resolve('L&entry/src/main/ets/Main&;', '@normalized:N&common&com.missing.bundle&common/src/main/ets/utils/LogUtil&'),
    null,
  );

  assert.deepEqual(classifyUnresolvedModuleRequest('@ohos:app.ability.ServiceExtensionAbility'), {
    kind: 'external-sdk', targetBundleName: null, targetModuleName: null,
  });
  assert.deepEqual(classifyUnresolvedModuleRequest('@normalized:N&common&&common/src/main/ets/utils/LogUtil&'), {
    kind: 'external-package', targetBundleName: null, targetModuleName: 'common',
  });
  assert.deepEqual(classifyUnresolvedModuleRequest('@bundle:com.other/shared/ets/Foo'), {
    kind: 'external-package', targetBundleName: 'com.other', targetModuleName: 'shared',
  });
});
