import { snapshot, restore } from "./operations.mjs";
process.umask(0o077);
const [operation,source,target]=process.argv.slice(2);
if(!["backup","restore"].includes(operation)||!source||!target){
  console.error("Usage: node deploy/standalone/maintenance.mjs backup|restore SOURCE TARGET");process.exitCode=2;
}else{
  try{const hash=await (operation==="backup"?snapshot:restore)(source,target);console.log(operation+" complete; SHA-256 "+hash);}
  catch{console.error(operation+" failed; inspect database state, target and checksum");process.exitCode=1;}
}
