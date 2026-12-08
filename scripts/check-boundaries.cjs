const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../src');
function walk(dir){return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]);}
const files=walk(root).filter(f=>/\.(?:js|jsx|ts|tsx|cjs)$/.test(f)&&!f.includes('.test.'));
const extensions=['','.js','.jsx','.ts','.tsx','.cjs','.css','.json','/index.js','/index.jsx','/index.ts','/index.tsx'];
for(const file of files){
 const owner=path.relative(root,file).split(path.sep)[0],source=fs.readFileSync(file,'utf8');
 for(const match of source.matchAll(/(?:from\s*|require\s*\(|import\s*)['"](\.[^'"\n]+)['"]/g)){
  const spec=match[1];if(spec.includes('${'))continue;
  const target=path.resolve(path.dirname(file),spec);
  assert.ok(extensions.some(e=>fs.existsSync(target+e)),`Unresolved import: ${path.relative(root,file)} -> ${spec}`);
  const destination=path.relative(root,target).split(path.sep)[0];
  if(owner==='common')assert.ok(!['liveTrading','paperTrading'].includes(destination),`Shared code imports mode code: ${file} -> ${spec}`);
  if(owner==='paperTrading')assert.notEqual(destination,'liveTrading',`Paper imports live execution: ${file} -> ${spec}`);
  if(owner==='liveTrading')assert.notEqual(destination,'paperTrading',`Live imports paper execution: ${file} -> ${spec}`);
 }
 if(['common','paperTrading'].includes(owner))assert.ok(!/apiClient\.(?:post|put|delete|get)\(['"]\/api\/(?:order|trades|positions)\//.test(source),`Live API call outside liveTrading: ${file}`);
}
console.log('PASS: imports resolve; common is mode-independent; live/paper implementations have no cross-mode dependencies');
