import {execFileSync} from 'node:child_process';
import {readdirSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export function reviewSource(path:string){
  const p=path.replaceAll('\\','/').toLowerCase();
  if(/(^|\/)(数据清单\.csv|数据授权复核\.md|发布审查\.md|\.env(\..*)?|review\.json|.*\.log|.*\.png|.*\.jpe?g)$/.test(p)) return 'private-review';
  if(/(^|\/)(audit|transcripts|\.wish|\.git|\.cache)\/|(^|\/)(candidates|requirements)\.json$/.test(p)) return 'private-runtime';
  if(/\.(zip|7z|rar|tar|gz|tgz|bin|db|sqlite)$/.test(p)) return 'archive-review';
  if(/\.(eprj3|epro2?|elibz|efoo|efo|epl|kicad_mod|kicad_sym)$/.test(p)) return 'design-or-library';
  if(/(^|\/)(library|parts)\//.test(p)) return 'component-data';
  if(/(^|\/)(knowledge|rules\/raw)\//.test(p)||p.startsWith('prices/')||/dfm-jlc-.*\.yaml$/.test(p)) return 'platform-review';
  if(/\.(ger|gbr|gko|xlsx|csv|jsonl)$/.test(p)) return 'export-review';
  return null;
}

export function inspect(root:string,stage?:string){
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024}).split('\0');
  const findings=new Map<string,{scope:string;path:string;source:string;digest:string}>();
  function add(scope:string,path:string,digest:string,source=reviewSource(path)){
    if(source) findings.set(JSON.stringify([scope,path,digest]),{scope,path,source,digest});
  }
  if(stage){
    function walk(dir:string,prefix:string){
      for(const entry of readdirSync(dir,{withFileTypes:true})){
        const path=prefix+entry.name,file=join(dir,entry.name);
        if(entry.isDirectory() && ['.git','audit','.wish','transcripts'].includes(entry.name.toLowerCase())) add('stage',path,'','private-runtime');
        else if(entry.isDirectory()) walk(file,path+'/');
        else if(!entry.isFile()) add('stage',path,'','special-file');
        else if(reviewSource(path)) add('stage',path,createHash('sha256').update(readFileSync(file)).digest('hex'));
      }
    }
    walk(stage,'');
  }else{
    for(const row of git('ls-files','--stage','-z')){
      if(!row) continue;
      const i=row.indexOf('\t');
      add('index',row.slice(i+1),row.slice(0,i).split(' ')[1]!);
    }
    const changes=git('log','--all','--raw','--format=','--no-renames','--no-abbrev','-z');
    for(let i=0;i<changes.length;i++){
      const row=changes[i]!.trim();
      if(!row.startsWith(':')) continue;
      const [, ,oldId,newId]=row.split(' ');
      const path=changes[++i]!;
      for(const id of [oldId!,newId!]) if(!/^0+$/.test(id)) add('history',path,id);
    }
  }
  return Array.from(findings.values());
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const args=process.argv.slice(2);
  if(args.length && (args.length!==2||args[0]!=='--stage'||!args[1])) throw Error('usage: audit-data [--stage directory]');
  const findings=inspect(process.cwd(),args[1]);
  console.log(JSON.stringify({reviewRequired:findings.length,findings},null,2));
  if(findings.length) process.exitCode=2;
}
