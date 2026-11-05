import * as ts from 'typescript';
/** Body-only VM tests supply dependencies explicitly. Native ESM linking is covered by the M3 integration test. */
export function sourceScript(text:string):string {
 const file=ts.createSourceFile('view.js',text,ts.ScriptTarget.ES2022,true,ts.ScriptKind.JS);
 const ranges=file.statements.filter(statement=>ts.isImportDeclaration(statement)||ts.isExportDeclaration(statement))
  .map(statement=>({start:statement.getStart(file),end:statement.end}));
 for(const range of ranges.reverse())text=text.slice(0,range.start)+text.slice(range.end);
 return text;
}
