// Authority is derived only from active, administrator-certified Identity Graph
// relationships. Learned/proposed relationships are never authority grants.
export const ROLE_SCHEMA = "igl.runtime.role";
export const ROLE_RELATION = "igl.runtime.holds_role";
const MAX_REQUIREMENTS = 32;
const MAX_CANDIDATES = 256;
const MAX_APPROVAL_AGE_MS = 24 * 60 * 60 * 1000;

export async function roleMemberships(db, tenantId, now = Date.now()) {
  const {results:rows} = await db.prepare(`SELECT r.id AS relationshipId,r.from_id AS identityId,r.to_id AS roleId,
      r.effective_from AS starts,r.effective_to AS ends,i.type AS memberType
    FROM relationships r JOIN identities i ON i.id=r.from_id AND i.tenant_id=r.tenant_id
      JOIN identities role ON role.id=r.to_id AND role.tenant_id=r.tenant_id
    WHERE r.tenant_id=? AND r.type=? AND r.direction='directed' AND r.status='certified'
      AND i.status='active' AND role.status='active' AND role.type='other' AND role.schema_type=?
    ORDER BY r.id`).bind(tenantId,ROLE_RELATION,ROLE_SCHEMA).all();
  return rows.filter(r=>{
    const start=r.starts===null?-Infinity:Date.parse(r.starts);
    const end=r.ends===null?Infinity:Date.parse(r.ends);
    return start<=now && end>now;
  }).map(r=>({...r}));
}

// Match a distinct person to each required approval slot. Augmenting paths avoid
// incorrectly failing overlapping roles when a valid allocation does exist.
export function hasQuorum(requirements, eligible) {
  const slots=requirements.flatMap(r=>Array.from({length:r.count},()=>r.candidates.filter(id=>eligible.has(id))));
  if(slots.length>MAX_REQUIREMENTS || slots.some(s=>!s.length)) return false;
  const assignment=new Map();
  const assign=(slot,seen)=>{
    for(const candidate of slots[slot]){
      if(seen.has(candidate))continue;
      seen.add(candidate);
      if(!assignment.has(candidate)||assign(assignment.get(candidate),seen)){
        assignment.set(candidate,slot);return true;
      }
    }
    return false;
  };
  return slots.every((_,i)=>assign(i,new Set()));
}

export async function resolveApprovals(requirements, regulatoryApprovers, {actorId, memberships, identity}) {
  const groups=new Map();
  for(const r of [...requirements,...regulatoryApprovers.map(identityId=>({identityId,count:1,roleId:null}))]) {
    if(!r || !!r.identityId===!!r.roleId || !Number.isSafeInteger(r.count)||r.count<1||r.count>MAX_REQUIREMENTS || (r.identityId&&r.count!==1))return null;
    const key=r.identityId?"identity:"+r.identityId:"role:"+r.roleId;
    const possible=[...new Set(r.identityId?[r.identityId]:memberships.filter(m=>m.roleId===r.roleId&&m.memberType==="person").map(m=>m.identityId))].sort();
    const candidates=[];
    for(const id of possible)if(id!==actorId&&(await identity(id))?.type==="person")candidates.push(id);
    if(candidates.length>MAX_CANDIDATES)return null;
    const previous=groups.get(key);
    groups.set(key,{authorityType:r.identityId?"named-human":"certified-role",identityId:r.identityId??null,roleId:r.roleId??null,count:Math.max(r.count,previous?.count??0),candidates});
  }
  const resolved=[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,r])=>r);
  const approvers=[...new Set(resolved.flatMap(r=>r.candidates))].sort();
  if(approvers.length>MAX_CANDIDATES || !hasQuorum(resolved,new Set(approvers)))return null;
  return {requirements:resolved,approvers};
}

export async function activeApprovalIds(db,row,requirements,now=Date.now()) {
  const {results:approved}=await db.prepare(`SELECT a.approver_id,a.created_at,k.scopes FROM runtime_approvals a
    JOIN api_keys k ON k.id=a.key_id AND k.tenant_id=a.tenant_id AND k.identity_id=a.approver_id
    JOIN identities i ON i.id=a.approver_id AND i.tenant_id=a.tenant_id
    WHERE a.execution_id=? AND a.tenant_id=? AND a.decision='approve' AND a.request_hash=?
      AND a.policy_hash=? AND k.status='active' AND i.status='active' AND i.type='person'`)
    .bind(row.id,row.tenant_id,row.request_hash,row.policy_hash).all();
  const candidateIds=new Set(requirements.flatMap(r=>r.candidates));
  return new Set(approved.filter(a=>{
    const time=Date.parse(a.created_at);
    return candidateIds.has(a.approver_id)&&JSON.parse(a.scopes).includes("igl.execute")&&time<=now&&now-time<MAX_APPROVAL_AGE_MS;
  }).map(a=>a.approver_id));
}
