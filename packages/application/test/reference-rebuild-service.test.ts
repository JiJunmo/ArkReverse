import assert from 'node:assert/strict';
import { access, copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BASELINE_POLICY_VERSION, HeadlessProjectSession, LightweightProjectPreparationService, ProjectService, rebuildProjectReferenceIndex } from '../src/index.js';
const root = new URL('../../../../',import.meta.url).pathname;
const native = join(root,'build/dev/native/arkr-raw-inspect'), fixture = join(root,'artifacts/fixtures/p1/basic-control-flow.abc');

test('reference rebuild uses stored input after original removal and retains entity annotations',async context=>{
  try {await access(native);await access(fixture);}catch{context.skip('Pinned fixture/native worker unavailable');return;}
  const temporary=await mkdtemp(join(tmpdir(),'arkreverse-reference-rebuild-'));
  const input=join(temporary,'original.abc');await copyFile(fixture,input);
  const project=await ProjectService.create(join(temporary,'fixture.arkr'));
  try {
    const first=await new LightweightProjectPreparationService(project).prepare({inputPath:input,workerPath:native});
    const artifact=first.artifacts[0]!;
    const catalog=JSON.parse(await readFile(project.artifacts.objectPath(artifact.catalogArtifactId),'utf8'));
    const fn=[...catalog.units[0].functions,...catalog.units[0].internalFunctions,...catalog.units[0].classes.flatMap((cls:any)=>[cls.constructor,...cls.methods])][0];
    let index=await project.openIndex();
    index.setAnnotation({entityKey:fn.entityKey,artifactId:artifact.abcArtifactId,entityKind:'function',originalEntityId:fn.originalEntityId},'comment','keep this evidence');
    index.close();
    await rm(input);
    const rebuilt=await rebuildProjectReferenceIndex(project,{workerPath:native});
    assert.equal(rebuilt.artifacts[0]!.abcArtifactId,artifact.abcArtifactId);
    assert.equal(rebuilt.context.artifacts[0]!.baselinePolicyVersion,BASELINE_POLICY_VERSION);
    index=await project.openIndex();
    try {
      assert.ok(JSON.stringify(index.annotationSnapshot()).includes('keep this evidence'));
      const session=await HeadlessProjectSession.attach(project,index,{workerPath:native});
      const availability=await session.availability();
      assert.equal(availability.indexCoverage.current,true);
      assert.equal(availability.indexCoverage.referenceEngine,'ssa-value-flow-v1');
    }finally{index.close();}
  }finally{await project.close();await rm(temporary,{recursive:true,force:true});}
});
