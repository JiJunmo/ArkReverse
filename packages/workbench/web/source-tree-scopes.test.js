import assert from 'node:assert/strict';
import test from 'node:test';
import {scopedChildren, independentFunctions, ownsFunction, classPublicNames} from './source-tree-scopes.js';

test('callback tree groups single-owner functions and keeps shared or module-created functions discoverable', () => {
  const fn=id=>({id,symbolName:id}),ctor=fn('ctor'),method=fn('method'),init=fn('func_main_0');
  const scope=parent=>({parentEntityKey:parent,creationSites:[{ownerEntityKey:parent}]});
  const file={classes:[{constructor:ctor,methods:[method]}],functions:[init],
    internalFunctions:['callback','nested','shared','top','unknown'].map(fn),functionScopes:{
      callback:scope('method'),nested:scope('callback'),shared:{...scope(null),creationSites:[{},{}]},top:scope('func_main_0'),unknown:scope('missing')},
    classNames:[{constructorEntityKey:'ctor',publicNames:['PublicName']}]};
  assert.deepEqual(scopedChildren(file,method).map(fn=>fn.id),['callback']);
  assert.deepEqual(scopedChildren(file,fn('callback')).map(fn=>fn.id),['nested']);
  assert.deepEqual(independentFunctions(file).map(fn=>fn.id),['shared','top','unknown']);
  assert.deepEqual(scopedChildren(file,init),[]);assert.ok(ownsFunction(file,'method','nested'));assert.ok(!ownsFunction(file,'ctor','nested'));
  assert.deepEqual(classPublicNames(file,{constructor:ctor}),['PublicName']);
  file.functionScopes.callback=scope('nested');assert.ok(!ownsFunction(file,'absent','nested'));
});
