// This is a local consistency check of a user-selected export. Neither the
// record nor a reported chain status is an independent source of authority.
const hex = s => typeof s==="string" && /^[a-f0-9]{64}$/i.test(s);
const present = s => typeof s==="string" && s.trim().length>0 && s.length<=240;

export async function fingerprint(bytes) {
  const buffer=await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(buffer),v=>v.toString(16).padStart(2,"0")).join("");
}

export async function compare(record,report) {
  if(!record?.size || record.size>4*1024*1024 || !report?.size || report.size>32*1024*1024)
    throw Error("Choose a record up to 4 MB and a report up to 32 MB. Both need content.");
  const bytes=await record.arrayBuffer();
  let data;
  try {data=JSON.parse(new TextDecoder().decode(bytes));} catch {}
  const f=data?.filing;
  if(!f||![f.id,f.form,f.file,String(f.p5??"")].every(present)||!hex(f.hash)||
     !Array.isArray(data.log)||typeof data.chain?.ok!=="boolean"||!present(data.exported_at)||
     !Number.isFinite(Date.parse(data.exported_at)))
    throw Error("Use Download record (JSON) in WellReporter’s Chain of custody. Then choose the report it goes with.");
  const file=await fingerprint(await report.arrayBuffer());
  const match=file===f.hash.toLowerCase();
  const approvals=data.log.filter(x=>x?.event==="filing_approved");
  const approval=approvals.at(-1);
  const ok=present(f.approved_by)&&present(f.approved_at)&&Number.isFinite(Date.parse(f.approved_at))&&
    String(approval?.submission_id)===String(f.id)&&String(approval?.p5)===String(f.p5)&&
    approval?.actor===f.approved_by&&approval.detail?.form===f.form&&
    (approval.detail.period??"")===(f.period??"")&&approval.detail.hash===f.hash;
  const chain=data.chain.ok===true&&Number.isSafeInteger(data.chain.n)&&data.chain.n>=data.log.length;
  const issues=f.status==="rejected"||!!(f.validation_errors&&
    (!Array.isArray(f.validation_errors)||f.validation_errors.length));
  const problem=!match?"The file changed. Choose the copy named in the record.":
    !chain?"WellReporter flagged the history. Ask the operator to review it.":
    !ok?"No matching approval. Review this version in WellReporter and export a new record.":
    issues?"WellReporter shows a rejection or errors. Check the filing before you continue.":"";
  return {problem,match,ok,chain,issues,file,record:await fingerprint(bytes),approved:f.hash.toLowerCase(),
    name:f.file,form:f.form,period:String(f.period??"").slice(0,48),operator:String(f.p5),by:ok?f.approved_by:"",
    date:data.exported_at};
}

export async function example(changed) {
  const report=new Blob(["Lease,Oil (bbl)\nA,125\n"]);
  const hash=await fingerprint(await report.arrayBuffer());
  const filing={p5:"000001",form:"PR",period:"2026-11",file:"November.csv",id:"sample",hash,
    approved_by:"Casey (example)",approved_at:"2026-12-01T12:00:00Z"};
  const record=new Blob([JSON.stringify({filing,chain:{ok:true,n:1},exported_at:"2026-12-02T01:00:00Z",
    log:[{event:"filing_approved",submission_id:filing.id,p5:filing.p5,actor:filing.approved_by,
      detail:{form:filing.form,period:filing.period,hash}}]})]);
  return compare(record,changed?new Blob(["Lease,Oil (bbl)\nA,152\n"]):report);
}
