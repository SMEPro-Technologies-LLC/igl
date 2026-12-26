const esc = value => String(value??'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fold = value => value.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const unique = a=>[...new Set(a)];
const fmt = n=>n.toLocaleString('en-US');
const syllabus = id=>'https://lamar.campusconcourse.com/view_syllabus?course_id='+id;
const banner = 'https://infosysss.lamar.edu/StudentRegistrationSsb/ssb/term/termSelection?mode=search';
const labels={same:'Same sections',partial:'Different sections',absent:'Only in Concourse',pair:'Exact section',text:'Shared text',name:'Name & dates',other:'No clear link',parent:'Only in Banner'};
const fields={15:'meeting times',17:'objectives',18:'outcomes',19:'materials',20:'policies',21:'grading',23:'outline'};
const period = p=>p?.length?p.map(x=>x.slice(0,5)).join(' – '):'No dates';
const meets = b=>b.meeting.map(x=>x[0]===x[1]?x[0].slice(0,5):period(x)).join(', ')||'No meeting dates';
const badge=t=>'<span class="pill '+(t==='text'?'textTone':t==='pair'?'pairTone':t)+'">'+labels[t]+'</span>';
const external=(url,title)=>'<a target="_blank" rel="noopener" href="'+esc(url)+'">'+esc(title)+' ↗</a>';
const btn=(title,action,cls='text')=>'<button class="'+cls+'" '+action+'>'+esc(title)+'</button>';
const $=id=>document.getElementById(id);

export function indexData(data) {
  const schedule=new Map(data.banner.map(x=>[x.crn,x])), courses=new Map(), used=new Set();
  const records=data.listings.map(x=>({...x,b:schedule.get(x.link)}));
  for(const r of records){
    if(!courses.has(r.code)) courses.set(r.code,{code:r.code,dept:r.dept,unit:r.unit,rows:[],bs:[]});
    const c=courses.get(r.code);
    c.rows.push(r);
    if(r.b){
      if(used.has(r.link)||r.b.code!==r.code||r.b.section!==r.section||r.b.title!==r.title||r.b.primary!==r.instructor)throw Error('Bad section join');
      used.add(r.link);
    }
  }
  for(const b of data.banner){
    const c=courses.get(b.code);
    c.bs.push(b);
    if(!used.has(b.crn)){
      const r={code:c.code,title:b.title,section:b.section,id:'',link:b.crn,b,unit:c.unit,dept:c.dept,why:'parent',instructor:'',related:[]};
      records.push(r);c.rows.push(r);
    }
  }
  for(const c of courses.values()){
    c.status=!c.bs.length?'absent':c.rows.some(r=>r.why!=='pair')?'partial':'same';
    c.title=(c.rows.find(r=>r.why==='pair')||c.rows[0]).title;
    c.count=c.rows.filter(r=>r.id).length;
    c.gaps=c.rows.filter(r=>r.why!=='pair').length;
    c.rows.sort((a,b)=>a.section.localeCompare(b.section)||a.id.localeCompare(b.id));
    for(const r of c.rows) {
      r.status=c.status;
      r.repeated=c.rows.filter(x=>x.section===r.section).length>1;
      r.search=fold([r.code,r.code.replace('-',''),r.title,'Section',r.section,r.id,r.instructor,r.unit,r.dept,r.b?'CRN '+r.link+' '+r.b.teachers.join(' ')+' '+r.b.subject:''].join(' '));
    }
  }
  return {schedule,courses,records};
}
export function filterRows(records,mode,q,unit,dept){
  const query=fold(q).replace(/^art 1301/,'arts 1301').replace(/^accounting 2301/,'acct 2301');
  const code=query.match(/^([a-z]{2,6}) ?(\d{3,4})( |$)/);
  const exact=code&&!['id','crn'].includes(code[1])?(code[1]+'-'+code[2]).toUpperCase():'';
  const words=(exact?query.slice(code[0].length):query).split(' ');
  return records.filter(r=>(!unit||r.unit===unit)&&(!dept||r.dept===dept)&&
    (!exact||r.code===exact)&&words.every(w=>r.search.includes(w))&&
    (!mode||mode===r.why||mode===r.status||mode==='gaps'&&r.why!=='pair'||mode==='extra'&&!r.b||
     mode==='zero'&&r.section==='00'||mode==='repeat'&&r.repeated||mode==='team'&&r.b?.teachers.length>1||
     mode==='date'&&r.id==='80203'||mode==='missing'&&r.id&&!r.instructor));
}
export function explain(r,c) {
  if(r.why==='parent')return 'Banner marks CRN 13187 as Parent, section 0. Concourse has 00, ID 79686, with a similar title. The labels differ and no shared key proves they are the same.';
  if(r.id==='80203')return 'The syllabus describes hybrid teaching with a required residency on Nov 6–8. Banner shows those meeting dates. Concourse shows the full Oct 12–Dec 10 course period.';
  if(r.why==='pair')return 'Course, section, title and primary instructor agree.'+(r.b.teachers.length>1?' Banner also names additional instructors. The Concourse listing shows the primary instructor.':' Published date ranges agree.')+(['77824','77825'].includes(r.id)?' The syllabus meeting text also gives this CRN.':'');
  const start=r.why==='absent'?'No public Banner result for '+r.code+'.':'Banner lists '+r.code+' without section '+r.section+'.';
  let detail={absent:'The schedule does not explain why this course is absent.',text:'Another section has the same dates and shares substantial syllabus text, including grading. A shared template could explain the overlap.',name:'Another section lists the same instructor and dates. Those details alone cannot identify a section.',other:'No other matched syllabus met the text or instructor and date tests.'}[r.why];
  if(r.id==='78238')detail='The public title identifies a mass-registration placeholder. It may be administrative.';
  if(r.id==='79686')detail+=' Banner lists 0 (Parent), CRN 13187. Check the parent mapping before equating 0 and 00.';
  return start+' '+detail+(r.repeated?' '+c.rows.filter(x=>x.section===r.section).length+' syllabus IDs share this label.':'');
}
export function exportText(rows,idx){
  const lines=[['Term','Public snapshot','Unit','Department','Code','Course result','Finding','Concourse section','Syllabus ID','Concourse title','Instructor in listing','Syllabus dates','Banner section','CRN','Banner title','Primary instructor','All Banner instructors','Meeting dates','Campus','Banner page','Subject','Other possible CRNs (unconfirmed)','Evidence','Syllabus URL','Banner search']];
  for(const r of rows){
    const b=r.b,c=idx.courses.get(r.code);
    lines.push(['Fall 2026','2026-12-26',r.unit,r.dept,r.code,labels[c.status],labels[r.why],r.id?r.section:'',r.id,r.id?r.title:'',r.instructor,r.id?period(r.period):'',b?.section,b?.crn,b?.title,b?.primary,b?.teachers.join(' / '),b?meets(b):'',b?.campus,b?.page,c.bs[0]?.subject,r.related.map(x=>x.crn).join(' / '),explain(r,c),r.id?syllabus(r.id):'',banner]);
  }
  return lines.map(line=>line.map(x=>'"'+(/^\s*[=+@-]/.test(x)?"'":'')+String(x??'').replaceAll('"','""')+'"').join(',')).join('\r\n');
}
function evidence(r,c,idx){
  const b=r.b;
  const x=r.id?'<h3>'+esc(r.title)+'</h3><p>Section '+esc(r.section)+' · ID '+r.id+'</p><p>'+esc(r.instructor||'No name in the search result')+'</p><p>'+period(r.period)+' · 2026</p>'+external(syllabus(r.id),'Open syllabus'):'<h3>No exact section label</h3><p>Other labels here include '+esc(unique(c.rows.filter(x=>x.id).map(x=>x.section)).join(', '))+'</p>'+external(syllabus('79686'),'Inspect section 00');
  const y=b?'<h3>'+esc(b.title)+'</h3><p>Section '+esc(b.section)+' · CRN '+b.crn+' · Page '+b.page+'</p><p>'+esc(b.primary||'No instructor listed')+(b.teachers.length>1?' · Also listed '+esc(b.teachers.filter(n=>n!==b.primary).join(', ')):'')+'</p><p>'+meets(b)+' · '+esc(b.campus)+'</p>':'<h3>'+(c.bs.length?'No exact section label':'No public course result')+'</h3><p>'+esc(c.bs.map(x=>x.section+' · '+x.crn).join(' / ')||'No section or CRN returned for this course code.')+'</p>';
  const links=r.related.map(m=>{
    const a=idx.schedule.get(m.crn);
    return '<div class="hint"><b>Possible link · Section '+esc(a.section)+' · CRN '+m.crn+'</b><p>Same course and date range'+(m.sameName?' and instructor':'')+'. '+(m.fields.length?'Identical fields include '+m.fields.map(f=>fields[f]).join(', ')+'.':'')+'</p>'+external(syllabus(m.id),'Compare syllabus '+m.id)+'</div>';
  }).join('');
  const teachers=unique([r.instructor,...(b?.teachers||[])]).filter(Boolean);
  const pivots=teachers.length?'<div class="pills"><span class="dim">Find other listings</span>'+teachers.map(n=>btn(n+' ↗','data-person="'+esc(n)+'"','')).join('')+'</div>':'';
  return '<div class="explain">'+badge(r.why)+'<p>'+esc(explain(r,c))+'</p><div class="evidence"><article><div class="kicker">Concourse · Syllabus</div>'+x+'</article><article><div class="kicker">Banner · Public schedule</div>'+y+external(banner,'Open Banner')+'</article></div>'+pivots+links+
    (r.why!=='pair'?'<p><b>To confirm</b> &nbsp; '+(c.bs.length?'Check the syllabus ID against the registrar’s CRN and parent section records.':'Check offering status, term dates and public visibility with the registrar.')+'</p>':'')+
    '<p class="dim">Banner search &nbsp;·&nbsp; Fall 2026 / '+esc(c.bs[0]?.subject||r.code.split('-')[0])+' / '+r.code.split('-')[1]+' &nbsp;·&nbsp; Dates shown as MM/DD</p></div>';
}
function compareView(rows){
  return '<div class="scroll"><table><thead><tr><th>Concourse · Syllabus</th><th>Banner · Schedule</th><th>Finding</th><th>Evidence</th></tr></thead><tbody>'+
    rows.map((r,i)=>'<tr data-i="'+i+'"><td><small>'+esc(r.code)+'</small>'+(r.id?'<b>Section '+esc(r.section)+'</b> &nbsp; '+esc(r.instructor||'Name not listed')+'<small>ID '+r.id+' · '+period(r.period)+'</small>':'No exact label')+'</td><td>'+(r.b?'<b>Section '+esc(r.section)+'</b> &nbsp; '+esc(r.b.primary||'Parent')+'<small>CRN '+r.link+' · '+meets(r.b)+'</small>':r.why==='absent'?'Course not listed':'Section not listed')+'</td><td>'+badge(r.why)+(r.repeated?'<small>Repeated label</small>':r.id==='80203'?'<small>Residency dates</small>':r.b?.teachers.length>1?'<small>Additional instructor</small>':'')+'</td><td>'+btn('Details ↗','data-open="'+i+'"')+'</td></tr>').join('')+'</tbody></table></div>';
}
// The map uses the audited records as its only source of entities and links.
const icons={
  search:'<circle cx="10" cy="10" r="6.8"/><path d="m15 15 6 6"/>',
  info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.5"/>',
  flag:'<path d="M5 21V4q4-2 8 0t7 0v10q-3 2-7 0t-8 0"/>',
  fit:'<path d="M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5"/>',
  list:'<path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1"/>',
  graph:'<circle cx="5" cy="12" r="3"/><circle cx="18" cy="5" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8 11 7-5M8 13l7 5"/>',
  download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  back:'<path d="M20 12H4m7-7-7 7 7 7"/>',
  college:'<path d="M2 9 12 3l10 6H2zm1 11h18M5 17V12m5 5V12m4 5V12m5 5V12"/>',
  science:'<ellipse cx="12" cy="12" rx="11" ry="4.2" transform="rotate(45 12 12)"/><ellipse cx="12" cy="12" rx="11" ry="4.2" transform="rotate(-45 12 12)"/><circle cx="12" cy="12" r="1"/>',
  business:'<rect x="2" y="7" width="20" height="14" rx="3"/><path d="M8 7V4h8v3M2 12q10 4 20 0m-10 1v3"/>',
  art:'<path d="M12 22a10 10 0 1 1 10-10c0 6-6 1-8 4s3 6-2 6Z"/><circle cx="7" cy="13" r="1"/><circle cx="9" cy="8" r="1"/><circle cx="15" cy="8" r="1"/>',
  edu:'<path d="M1 9 12 4l11 5-11 5zm4 2v6q7 5 14 0v-6m3-1v7"/>',
  care:'<path d="M12 21 3.5 12a5.8 5.8 0 0 1 8.5-8 5.8 5.8 0 0 1 8.5 8L12 21Z" transform="translate(0,1)"/><path d="M5 12h4l2-4 2 8 2-4h4"/>',
  engineering:'<path d="m10 2-.6 2.4-2 .9-2.2-1.1-2.1 3 1.6 1.9-.5 2.1L2 12v3l2.6.4 1.1 1.9-.7 2 3 1.8 1.6-1.8 2.2.3 1.3 2.2 3.1-1-.2-2.5 1.7-1.4 2.5.4 1.4-3.2-2.1-1.5-.1-2.2 2-1.7-1.7-3-2.4.6L15.5 5 15 2.5Z"/><circle cx="12" cy="12" r="4"/>',
  book:'<path d="M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14"/>',
  person:'<circle cx="12" cy="8" r="4"/><path d="M4 21a8 7 0 1 1 16 0"/>',
  other:'<path d="M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5"/>',
  compass:'<circle cx="12" cy="12" r="10"/><path d="m16 8-2 6-6 2 2-6z"/>'
};
const ico=(id,x=0,y=0,w=20,col='currentColor')=>'<svg x="'+x+'" y="'+y+'" width="'+w+'" height="'+w+'" viewBox="0 0 24 24" fill="none" stroke="'+col+'" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+icons[id]+'</svg>';
const groups=[
 ['College of Arts and Sciences','Arts & Sciences','science','#66c5ff'],
 ['College of Business','Business','business','#60e2c5'],
 ['College of Engineering','Engineering','engineering','#aca1ff'],
 ['College of Nursing and Health Professions','Nursing & Health','care','#ff95ae'],
 ['College of Fine Arts and Communications','Fine Arts & Communications','art','#f5ac68'],
 ['College of Education and Human Development','Education & Human Development','edu','#8cdb95'],
 ['Freshman Year Experience','Freshman Year Experience','compass','#b5c6e3'],
 ['No College Designated','No College Designated','other','#b5c6e3']
];
const shortDept={'Drayer Dept Elec Engineering':'Electrical Engineering','Dan F Smith Dept of Chem Engr':'Chemical Engineering','Mary Morgan Moore Dept Music':'Music','JoAnne Dishman School Nursing':'Nursing','Accounting Finance and Economics':'Accounting, Finance & Economics','Management Marketing General Business':'Management & Marketing','Clinical Medical Laboratory Sciences':'Medical Laboratory Sciences','English and Modern Languages':'English & Languages','Deaf Studies Deaf Ed':'Deaf Studies','Nutrition, Hospitality, Human Services':'Nutrition & Hospitality'};
const short=s=>shortDept[s]||s;
const count=(n,word,plural=word+'s')=>fmt(n)+' '+(n===1?word:plural);
const personNames=r=>unique([r.instructor,...(r.b?.teachers||[])]).filter(Boolean);
const sid=r=>r.id||'CRN '+r.link;
const label=(x,y,str,size=14,fill='#f2f6ff',weight=500,align='middle',extra='')=>'<text class="caption" x="'+x+'" y="'+y+'" font-size="'+size+'" fill="'+fill+'" font-weight="'+weight+'" text-anchor="'+align+'" '+extra+'>'+esc(str)+'</text>';
const circle=(x,y,r,fill,stroke='none',width=1,extra='')=>'<circle cx="'+x+'" cy="'+y+'" r="'+r+'" fill="'+fill+'" stroke="'+stroke+'" stroke-width="'+width+'" '+extra+'/>';
const glow=(x,y,r,color,a=.2)=>'<g pointer-events="none" color="'+color+'" opacity="'+a+'">'+circle(x,y,r,'url(#aura)')+'</g>';
const headSVG='<defs><radialGradient id="aura"><stop stop-color="currentColor"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient><linearGradient id="glass" x2="1" y2="1"><stop stop-color="#314d83"/><stop offset="1" stop-color="#14264e"/></linearGradient></defs>';
const mark=(x,y,r)=>glow(x,y,r*2.8,'#467dff',.34)+circle(x,y,r+14,'none','#5078c1',.8,'stroke-opacity=".48" stroke-dasharray="2 5"')+circle(x,y,r+7,'#376efa15','#406291',1)+circle(x,y,r,'url(#glass)','#a3c8ff',1.7)+
  '<g transform="translate('+x+' '+y+') scale('+(r/57)+')" fill="none" stroke="#eff6ff" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"><path d="M-27-7 0-22 27-7Zm4 5h46m-47 21h48m-53 5h58M0-22v-10l11 3-11 3M-20 3v11m8-11v11m8-11v11M4 3v11m8-11v11m8-11v11"/><circle cy="-12" r="1.5" fill="#fff" stroke="none"/></g>';
const trim=(s,n)=>s.length>n?s.slice(0,n-1)+'…':s;
const words=(s,n)=>{
  const parts=[''];for(const w of s.split(' ')){
    if(parts.at(-1).length+w.length+1>n&&parts.at(-1))parts.push('');
    parts[parts.length-1]+=(parts.at(-1)?' ':'')+w;
  }return parts;
};
function buildGraph(idx) {
  const units=new Map(),depts=new Map(),people=new Map(),sections=new Map();
  for(const c of idx.courses.values()){
    if(!units.has(c.unit))units.set(c.unit,{name:c.unit,depts:[],courses:[]});
    const u=units.get(c.unit);
    if(!depts.has(c.dept)){depts.set(c.dept,{name:c.dept,unit:c.unit,courses:[]});u.depts.push(c.dept)}
    u.courses.push(c.code);depts.get(c.dept).courses.push(c.code);
    for(const r of c.rows){
      sections.set(sid(r),r);
      for(const name of personNames(r)){
        if(!people.has(name))people.set(name,[]);
        people.get(name).push(r);
      }
    }
  }
  for(const u of units.values())u.depts.sort((a,b)=>depts.get(b).courses.length-depts.get(a).courses.length);
  for(const d of depts.values())d.courses.sort();
  return {units,depts,people,sections};
}
function showData(data){
  const idx=indexData(data),{courses,records}=idx,{units,depts,people,sections}=buildGraph(idx);
  const canvas=$('canvas'),scene=$('scene'),dir=$('directory'),q=$('q'),results=$('results');
  for(const n of document.querySelectorAll('[data-icon]')) n.innerHTML=ico(n.dataset.icon);
  const home={type:'home',name:'Lamar University',page:0};
  let focus=home,history=[],view='map',zoom=1,pan=[0,0],W,H,mobile,targets=[],edges='',nodes='',depth=[],menu=[],selected=-1;
  const colorFor=unit=>groups.find(g=>g[0]===unit)?.[3]||'#92b6ff';
  function loc(t,n){return {type:t,name:n,page:0}}
  function node(t,name,title,info,markup,group=''){
    const id=targets.push({t,name,title,info,group})-1;
    return '<g class="item" role="button" tabindex="0" aria-label="'+esc(title)+'" data-node="'+id+'">'+markup+'</g>';
  }
  function wire(a,b,color,group,kind='branch',curve=0){
    const [x,y]=a,[xx,yy]=b,dx=xx-x;
    const path='M'+x+' '+y+' C'+(x+dx*.42)+' '+(y+curve)+' '+(xx-dx*.38)+' '+(yy-curve)+' '+xx+' '+yy;
    const thick=kind==='major',thin=kind==='minor';
    edges+='<path class="edge" data-group="'+esc(group)+'" d="'+path+'" stroke="'+color+'" stroke-opacity="'+(thick?.75:thin?.29:.5)+'" stroke-width="'+(thick?1.8:thin?1:1.35)+'"/>';
    if(thick){
      const k=.62;
      const px=x+dx*(3*(1-k)**2*k*.42+3*(1-k)*k*k*.62+k**3),py=y+(yy-y)*k*k*(3-2*k)+3*(1-k)*k*(1-2*k)*curve;
      edges+=circle(px,py,3,color,'#0d192c',1);
    }
  }
  const ring=(x,y,r,col,icon)=>glow(x,y,r*2.35,col,.17)+circle(x,y,r+5,col+'0e',col+'35')+circle(x,y,r,'#111c30',col,1.5)+circle(x,y,r-1,col+'14')+circle(x,y,r+10,'none',col,1,'class="focusring"')+ico(icon,x-r*.48,y-r*.48,r*.96,col);
  function overview(){
    W=mobile?390:1320;H=mobile?630:710;
    const X=W/2,Y=mobile?288:319;
    const places=mobile?[[86,118],[304,118],[67,279],[323,279],[83,461],[307,461],[195,53],[195,563]]:[[413,125],[907,125],[305,322],[1015,322],[392,531],[928,531],[660,58],[660,610]];
    const fans=[
      [[96,95],[180,35],[268,77],[147,148],[242,173],[264,216],[84,197],[321,35],[110,56],[213,117],[304,143],[339,82],[208,215],[274,26]],
      [[1085,36],[1168,101],[1124,165],[1200,193],[1024,74]],
      [[115,265],[146,332],[86,408],[219,405],[185,294],[208,364]],
      [[1186,271],[1211,341],[1164,400],[1240,420],[1127,315],[1107,359]],
      [[203,489],[108,555],[222,626],[156,668]],
      [[1104,498],[1166,564],[1112,642],[1210,672],[1212,469]],
      [[795,40]],[[531,655]]
    ];
    const named=[[0,1,3,5],[0,1,2],[0,1,2],[0,1,2],[0,1,2],[0,1,2],[],[]];
    groups.forEach(([unit,title,icon,color],i)=>{
      const u=units.get(unit),[x,y]=places[i],minor=i>=6;
      wire([X,Y],[x,y],color,unit,minor?'minor':'major');
      u.depts.forEach((d,j)=>{
        let [dx,dy]=fans[i][j];
        if(mobile){
          const angle=(i%2?0:Math.PI)+(j-(u.depts.length-1)/2)*Math.min(.62,2.2/Math.max(1,u.depts.length-1));
          const r=j%2?39:48;
          dx=x+Math.cos(angle)*r;dy=y+Math.sin(angle)*r;
          if(minor)return;
        }
        wire([x,y],[dx,dy],color,unit,'branch',(x-dx)*.04);
        const namedNode=!mobile&&named[i].includes(j);
        const size=mobile?3:namedNode?6:4.4;
        let html=circle(dx,dy,mobile?7:14,'transparent')+glow(dx,dy,size*3.1,color,.27)+circle(dx,dy,size,color,color+'49',4)+circle(dx,dy,size+6,'none',color,1,'class="focusring"');
        if(namedNode)html+=label(dx,dy-15,short(d),14,'#c2d1e6',500);
        nodes+=node('dept',d,d,count(depts.get(d).courses.length,'course'),html,unit);
      });
      const r=mobile?(minor?14:22):(minor?19:34);
      let lines=words(title,mobile?17:25);
      const ty=y+r+(mobile?18:28);
      let html=ring(x,y,r,color,icon);
      lines.forEach((s,j)=>html+=label(x,ty+j*(mobile?14:21),s,mobile?11.8:minor?14:19,minor?'#c1d1e9':'#f7faff',620));
      if(!minor)html+=label(x,ty+lines.length*(mobile?14:21)+2,count(u.courses.length,'course'),mobile?11:14,color,500);
      nodes+=node('unit',unit,unit,count(u.depts.length,'department')+' · '+count(u.courses.length,'course'),html,unit);
    });
    const R=mobile?35:60;
    nodes+=node('list','all','Lamar University','Browse all 1,115 courses',mark(X,Y,R)+label(X,Y+R+(mobile?28:42),'Lamar University',mobile?16:27,'#ffffff',650)+label(X,Y+R+(mobile?47:67),'1,115 courses',mobile?12:16,'#abc2e7',500));
    legend('<span><strong>6</strong> colleges</span><span><strong>42</strong> departments</span><span><strong>1,115</strong> courses</span>', 'Select a circle to explore');
  }
  function legend(html,hint){
    $('legend').innerHTML=html+(mobile?'':'<span class="sep">/</span><span>'+esc(hint)+'</span>');
  }
  function showBranch(){
    const {type,name}=focus, course=type==='course'?courses.get(name):null;
    const unit=type==='unit'?name:type==='dept'?depts.get(name).unit:course?.unit;
    const color=colorFor(unit), icon=type==='unit'?groups.find(x=>x[0]===name)[2]:type==='person'?'person':type==='dept'?'other':'book';
    const total=type==='unit'?units.get(name).depts:type==='dept'?depts.get(name).courses:course?course.rows:people.get(name);
    const split=['course','person'].includes(type);
    const n=mobile?6:split?7:14;
    const pages=Math.ceil(total.length/n);
    focus.page=Math.min(focus.page,pages-1);
    const chunk=total.slice(focus.page*n,(focus.page+1)*n);
    W=mobile?390:1240;H=mobile?635:680;
    const X=W/2,Y=mobile?split?255:98:294;
    const title=type==='unit'?groups.find(x=>x[0]===name)[1]:course?course.title:short(name);
    const summary=count(total.length,type==='unit'?'department':type==='dept'?'course':'record');
    let left=[],right=[];
    if(split){
      left=unique(chunk.flatMap(r=>course?personNames(r):[r.code])).map(key=>course?
         {t:'person',key,title:key,meta:count(total.filter(r=>personNames(r).includes(key)).length,'record')+' in this course',color:'#b9a6ff',icon:'person'}:
         {t:'course',key,title:key,meta:courses.get(key).title,color:colorFor(courses.get(key).unit),icon:'book'});
      right=chunk.map(r=>({t:'row',key:sid(r),title:'Section '+r.section+'  ·  '+(r.b?'CRN '+r.link:'ID '+r.id),
        meta:course?(r.instructor||'No name in listing')+(r.b&&r.id?'  /  ID '+r.id:''):r.code+'  /  '+(r.b?meets(r.b):period(r.period)),
        color:r.why==='pair'?'#61dfc2':'#ffba76',icon:r.why==='pair'?'book':'flag',why:r.why,
        refs:course?personNames(r):[r.code]}));
    }else{
      const items=chunk.map(key=>{
        if(type==='unit')return {t:'dept',key,title:short(key),meta:count(depts.get(key).courses.length,'course'),color,icon:'other'};
        const c=courses.get(key);
        return {t:'course',key,title:key,meta:c.title,color,icon:'book',gap:c.gaps};
      });
      if(mobile)right=items;
      else {left=items.slice(0,Math.ceil(items.length/2));right=items.slice(left.length)}
    }
    const titleLines=words(title,mobile?29:25);
    const center=mobile?25:46;
    const middle=ring(X,Y,center,color,icon)+label(X,Y-center-(mobile?14:23),course?name:type==='person'?'INSTRUCTOR NAME':type==='unit'?'ACADEMIC UNIT':'DEPARTMENT',mobile?11:14,color,650);
    const middleLabel=titleLines.map((s,i)=>label(X,Y+center+(mobile?22:39)+i*(mobile?17:26),s,mobile?15:22,'#fff',650)).join('')+
       label(X,Y+center+(mobile?25:44)+titleLines.length*(mobile?17:26),summary,mobile?12:15,'#afbfda');
    function drawSide(items,side){
      const isLeft=side<0, h=items.length, adj=mobile?split&&isLeft?Math.min(50,171/Math.max(1,h)):41:Math.min(115,555/Math.max(1,h));
      const visible=mobile&&split&&isLeft?items.slice(0,4):items;
      visible.forEach((obj,i)=>{
        let y=mobile?(split?(isLeft?34+i*adj:380+i*adj):234+i*59):327+(i-(h-1)/2)*adj;
        let x=mobile?(i%2?353:37):X+side*(246+46*Math.cos((i-(h-1)/2)*.49));
        const align=mobile?(i%2?'end':'start'):isLeft?'end':'start',tx=x+(align==='end'?-1:1)*(mobile?24:35);
        const g=obj.t+'|'+obj.key;
        wire([X,Y],[x,y],obj.color,g,split?'branch':'major');
        const r=mobile?13:20;
        const txt=label(tx,y-(mobile?1:2),trim(obj.title,mobile?34:29),mobile?13:17,'#f2f6ff',600,align)+
          label(tx,y+(mobile?13:18),trim(obj.meta,mobile?40:35),mobile?11:14,'#acbdd7',450,align);
        const hit='<rect x="'+(align==='end'?x-310:x-r-5)+'" y="'+(y-r-4)+'" width="'+(mobile?324:336)+'" height="'+(r*2+8)+'" fill="transparent"/>';
        let badge='';
        if(obj.gap)badge=circle(x+r*.81,y-r*.81,mobile?4:5,'#ffb96f','#121d30',1.5);
        nodes+=node(obj.t,obj.key,obj.title,obj.meta+(obj.gap?' · '+count(obj.gap,'unpaired record'):obj.why?' · '+labels[obj.why]:''),hit+ring(x,y,r,obj.color,obj.icon)+txt+badge,g);
        if(obj.refs)targets.at(-1).refs=obj.refs;
      });
      if(!mobile && h)nodes+=label(isLeft?238:1002,28,split?(isLeft?(course?'INSTRUCTORS':'COURSES'):'SECTION RECORDS'):type==='unit'?'DEPARTMENTS':'COURSES',13,'#97abc8',650,'middle','letter-spacing="2"');
      if(mobile&&isLeft&&items.length>4)nodes+=node('more',name,'See all connected names','View all names in this group',label(X,182,'See all '+items.length+' connections →',13,'#becbff',600));
    }
    drawSide(left,-1);drawSide(right,1);
    if(split&&!left.length)nodes+=label(mobile?X:200,mobile?100:340,'No instructor shown',15,'#a6b9d1');
    nodes+=node('list','focus',name,'Open the list for this selection',middle+middleLabel);
    if(split)legend('<span><i class="good"></i> Matched</span><span><i class="bad"></i> Unpaired</span>','Choose a section for source evidence');
    else legend('<span><strong>'+fmt(total.length)+'</strong> '+(type==='unit'?'departments':'courses')+'</span>'+(type==='dept'?'<span><i class="bad"></i> Has gaps</span>':''),'Choose a circle to explore');
    $('pagebar').hidden=pages<=1;
    if(pages>1){
      $('pagebar').innerHTML=btn('←','id="earlier" aria-label="Previous group" '+(!focus.page?'disabled':''),'')+'<span>'+(chunk.length===1?focus.page*n+1:(focus.page*n+1)+'–'+(focus.page*n+chunk.length))+' of '+total.length+'</span>'+btn('→','id="later" aria-label="Next group" '+(focus.page===pages-1?'disabled':''),'');
      for(const [id,delta] of [['earlier',-1],['later',1]])$(id).onclick=()=>{focus.page+=delta;paint()};
    }
    depth=left.map(o=>({...o,name:o.key,info:o.meta}));
  }
  function breadcrumb(){
    const {name,type}=focus;
    const crumb=type==='home'?'Lamar University':type==='unit'?groups.find(x=>x[0]===name)[1]:name;
    $('breadcrumbs').innerHTML=(history.length?'<button class="back" aria-label="Back">'+ico('back')+'</button>':'')+
      (type==='home'?'':btn('Lamar University','data-home="1"','')+'<span class="sep">/</span>')+
      (type==='dept'||type==='course'?btn(type==='dept'?groups.find(x=>x[0]===depts.get(name).unit)[1]:courses.get(name).dept,'id="up"','')+'<span class="sep">/</span>':'')+
      '<b>'+esc(crumb)+'</b><span class="sep">·</span><span class="season">Fall 2026</span>';
    const back=document.querySelector('.back');if(back)back.onclick=goBack;
    const base=document.querySelector('[data-home]');if(base)base.onclick=reset;
    if($('up'))$('up').onclick=()=>type==='dept'?visit('unit',depts.get(name).unit):visit('dept',courses.get(name).dept);
  }
  function position(){
    $('viewport').setAttribute('transform','translate('+(pan[0]+W*(1-zoom)/2)+' '+(pan[1]+H*(1-zoom)/2)+') scale('+zoom+')');
    $('fit').textContent=Math.round(zoom*100)+'%';
  }
  function restore(){zoom=1;pan=[0,0];position()}
  function paint(){
    targets=[];nodes='';edges='';$('peek').hidden=true;$('pagebar').hidden=true;
    mobile=canvas.clientWidth<720||canvas.clientHeight>canvas.clientWidth*1.25;
    q.placeholder=canvas.clientWidth>1060?'Search departments, courses, instructors…':canvas.clientWidth>860||mobile?'Search courses, names or IDs…':'Search Lamar…';
    if(focus.type==='home')overview();else showBranch();
    scene.setAttribute('viewBox','0 0 '+W+' '+H);
    scene.innerHTML=headSVG+'<g id="viewport">'+edges+nodes+'</g>';
    restore();
    const objects=[...scene.querySelectorAll('.item')],paths=[...scene.querySelectorAll('.edge')];
    for(const [i,g] of objects.entries()){
      const t=targets[i];
      const activate=()=>{if(moved)return;openTarget(t)};
      g.onclick=activate;g.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openTarget(t)}};
      g.onmouseenter=g.onfocus=()=>{
        if(drag)return;
        $('peek').innerHTML='<b>'+esc(t.title)+'</b><small>'+esc(t.info)+'</small>';
        $('peek').hidden=mobile;
        if(!t.group)return;
        const groups=new Set([t.group]);
        for(const a of targets)if(a.refs?.includes(t.name)||t.refs?.includes(a.name))groups.add(a.group);
        for(const p of paths){p.classList.toggle('hot',groups.has(p.dataset.group));p.classList.toggle('faint',!groups.has(p.dataset.group))}
        for(const [j,o] of objects.entries())o.classList.toggle('faint',!!targets[j].group&&!groups.has(targets[j].group));
      };
      g.onmouseleave=g.onblur=()=>{$('peek').hidden=true;for(const p of [...paths,...objects])p.classList.remove('hot','faint')};
    }
  }
  let moved=false,drag=null;
  scene.onpointerdown=e=>{if(e.button!==0)return;moved=false;drag=[e.clientX,e.clientY,...pan];};
  scene.onpointermove=e=>{
    if(!drag)return;
    const dx=e.clientX-drag[0],dy=e.clientY-drag[1];
    if(Math.hypot(dx,dy)<6&&!moved)return;
    moved=true;$('peek').hidden=true;scene.setPointerCapture(e.pointerId);
    const scale=Math.min(canvas.clientWidth/W,canvas.clientHeight/H);
    pan=[drag[2]+dx/scale,drag[3]+dy/scale];position();
  };
  window.addEventListener('pointerup',()=>{drag=null});
  scene.onpointercancel=()=>{drag=null};
  function zoomBy(factor){
    const value=Math.max(.5,Math.min(3.5,zoom*factor));
    pan=pan.map(n=>n*value/zoom);zoom=value;position();
  }
  $('minus').onclick=()=>zoomBy(1/1.2);$('plus').onclick=()=>zoomBy(1.2);
  $('fit').onclick=$('center').onclick=restore;
  scene.addEventListener('wheel',e=>{if(e.ctrlKey)return;e.preventDefault();zoomBy(e.deltaY<0?1.1:1/1.1)},{passive:false});
  const opts={'':'All findings',gaps:'Unpaired records',same:'Same sections',partial:'Different sections',absent:'Only in Concourse · courses',extra:'Only in Concourse · syllabi',parent:'Only in Banner',text:'Shared text',name:'Name & dates',other:'No clear link',pair:'Exact section',team:'Other instructors',date:'Residency dates',zero:'Section 00',repeat:'Repeated labels',missing:'No name shown'};
  const blank=()=>({mode:'',unit:'',dept:'',query:'',page:0});
  let filters=blank(),exportRows=records;
  function snapshot(){return {focus:{...focus},view,filters:{...filters}}}
  function goBack(){
    if(!history.length)return reset();
    const state=history.pop();focus=state.focus;filters=state.filters;view=state.view;render();
  }
  function visit(type,name){
    if(view==='map'&&focus.type===type&&focus.name===name)return;
    history.push(snapshot());focus=loc(type,name);view='map';filters=blank();render();
  }
  function reset(){focus={...home};history=[];view='map';filters=blank();render()}
  function review(){
    history.push(snapshot());focus={...home};view='list';filters=blank();filters.mode='gaps';render();
  }
  function inspect(r){
    if(!r)return;
    $('caption').textContent=r.code+'   /   Section '+r.section;
    $('evidence').innerHTML=evidence(r,courses.get(r.code),idx)+'<div class="pills">'+btn('Explore '+r.code,'id="exploreCode"','')+'</div>';
    for(const b of $('evidence').querySelectorAll('[data-person]'))b.onclick=()=>{$('inspect').close();visit('person',b.dataset.person)};
    $('exploreCode').onclick=()=>{$('inspect').close();visit('course',r.code)};
    $('inspect').showModal();$('inspect').scrollTop=0;
  }
  function scoped(){
    const {type,name}=focus;
    return type==='course'?courses.get(name).rows:type==='person'?people.get(name):
      type==='home'?records:records.filter(r=>r[type]===name);
  }
  const options=(values,val)=>Object.entries(values).map(([k,v])=>'<option value="'+esc(k)+'" '+(k===val?'selected':'')+'>'+esc(v)+'</option>').join('');
  function directory(){
    const f=filters,base=scoped(),detail=['person','course'].includes(focus.type);
    const picks=(key,values,caption)=>'<select id="'+key+'" aria-label="'+caption+'">'+options({'':caption,...Object.fromEntries(unique(values).sort().map(x=>[x,x]))},f[key])+'</select>';
    dir.innerHTML='<div class="filters"><b id="amount"></b><input id="filter" type="search" placeholder="Filter these records" aria-label="Filter these records" value="'+esc(f.query)+'">'+(focus.type==='home'?picks('unit',base.map(r=>r.unit),'All colleges'):'')+
      (['home','unit'].includes(focus.type)?picks('dept',base.filter(r=>!f.unit||f.unit===r.unit).map(r=>r.dept),'All departments'):'')+
      '<select id="mode" aria-label="Finding">'+options(opts,f.mode)+'</select>'+btn('Clear','id="clear"','')+'</div><div id="grid"></div>';
    function table(){
      const rows=filterRows(base,f.mode,f.query,f.unit,f.dept);
      exportRows=rows;
      const matches=new Map();
      for(const r of rows)matches.set(r.code,(matches.get(r.code)||0)+1);
      const keys=[...matches.keys()].sort((a,b)=>f.mode==='gaps'?courses.get(b).gaps-courses.get(a).gaps||a.localeCompare(b):a.localeCompare(b));
      const size=14,total=detail?rows.length:keys.length,start=f.page*size;
      $('export').disabled=!total;
      $('amount').textContent=count(keys.length,'course')+' · '+count(rows.length,'row');
      if(!total){$('grid').innerHTML='<p class="minor">No results. Clear filters to start again.</p>';return}
      const chunk=rows.slice(start,start+size);
      const cols=keys.slice(start,start+size).map(code=>{
        const c=courses.get(code);
        return '<tr data-code="'+code+'"><td>'+btn(code,'','text')+'<small>'+esc(c.title)+'</small></td><td>'+esc(c.dept)+'</td><td>'+c.count+'</td><td>'+c.bs.length+'</td><td>'+badge(c.status)+'</td><td>'+c.gaps+'</td><td>'+btn('Inspect →','data-rows="'+code+'"','text')+'</td></tr>';
      }).join('');
      $('grid').innerHTML=(detail?compareView(chunk):'<div class="scroll"><table><thead><tr><th>Open map</th><th>Department</th><th>Syllabi</th><th>Banner</th><th>All sections</th><th>Unpaired</th><th>Evidence</th></tr></thead><tbody>'+cols+'</tbody></table></div>')+
        '<div class="pager">'+btn('← Previous','id="prev" '+(!start?'disabled':''),'')+'<span>'+(start+1)+'–'+Math.min(start+size,total)+' of '+fmt(total)+'</span>'+btn('Next →','id="next" '+(start+size>=total?'disabled':''),'')+'</div>';
      for(const tr of dir.querySelectorAll('[data-code]'))tr.onclick=e=>{
        if(e.target.closest('[data-rows]')){
          history.push(snapshot());focus=loc('course',tr.dataset.code);filters=blank();filters.mode=f.mode;render();
        }else visit('course',tr.dataset.code);
      };
      for(const tr of dir.querySelectorAll('[data-i]'))tr.onclick=()=>inspect(chunk[+tr.dataset.i]);
      for(const [id,n] of [['prev',-1],['next',1]])$(id).onclick=()=>{f.page+=n;table();dir.scrollTop=0};
    }
    for(const k of ['mode','unit','dept'])if($(k))$(k).onchange=()=>{
      f[k]=$(k).value;f.page=0;
      if(k==='unit'){f.dept='';directory()}else table();
    };
    $('filter').oninput=()=>{f.query=$('filter').value;f.page=0;table()};
    $('clear').onclick=()=>{filters=blank();directory()};
    table();dir.scrollTop=0;
  }
  function render(){
    dismiss();breadcrumb();$('export').disabled=false;
    const map=view==='map';
    $('bottom').hidden=canvas.hidden=!map;dir.hidden=map;
    $('map').setAttribute('aria-pressed',String(map));$('list').setAttribute('aria-pressed',String(!map));
    $('export').title=map?'Export all comparison rows':'Export filtered comparison rows';
    if(map){exportRows=records;paint()}else directory();
  }
  function openTarget(t){
    dismiss();
    if(t.t==='row')inspect(sections.get(t.name));
    else if(t.t==='list')switchView('list');
    else if(t.t==='more')suggest(depth,'Linked records');
    else visit(t.t,t.name);
  }
  function switchView(next){
    if(next===view)return;
    history.push(snapshot());view=next;filters=blank();render();
  }
  const items=[];
  function add(t,name,title,info,alt=''){
    items.push({t,name,title,info,key:fold(name+' '+title+' '+alt)});
  }
  for(const u of units.values())add('unit',u.name,u.name,'Academic unit · '+count(u.courses.length,'course'));
  for(const d of depts.values())add('dept',d.name,d.name,'Department · '+count(d.courses.length,'course'),short(d.name));
  for(const c of courses.values())add('course',c.code,c.code+' · '+c.title,'Course · '+c.dept,c.code.replace('-','')+' '+unique(c.rows.map(r=>r.title)).join(' ')+' '+(c.bs[0]?.subject||'')+' '+c.code.split('-')[1]);
  for(const [name,rs] of people)add('person',name,name,'Instructor name · '+count(unique(rs.map(r=>r.code)).length,'course'));
  for(const r of records)add('row',sid(r),r.code+' · Section '+r.section,[r.id?'ID '+r.id:'',r.link?'CRN '+r.link:'',r.instructor].filter(Boolean).join(' · '),'ID '+r.id+' CRN '+r.link+' '+r.instructor+' '+r.code.replace('-',''));
  function dismiss(){results.hidden=true;q.value='';selected=-1;q.blur()}
  function suggest(list,heading){
    menu=list;selected=-1;
    results.innerHTML='<div class="minor">'+esc(heading)+'</div>'+list.map((t,i)=>btn('','data-item="'+i+'"','')).join('');
    for(const b of results.querySelectorAll('[data-item]')){
      const t=menu[+b.dataset.item];
      b.innerHTML=ico(({row:'list',person:'person',unit:'college',dept:'other',course:'book'})[t.t])+'<span>'+esc(t.title)+'<small>'+esc(t.info)+'</small></span>';
      b.onclick=()=>openTarget(t);
    }
    results.hidden=false;results.scrollTop=0;
  }
  function search(){
    const s=fold(q.value);
    if(!s){suggest([['dept','Computer Science'],['course','ARTS-1301'],['person','Julia Fischer'],['course','SOCI-3326']].map(([t,k])=>items.find(x=>x.t===t&&x.name===k)),'Try exploring');return}
    const terms=s.split(' ');
    const rank=t=>fold(t.name)===s?0:fold(t.title).startsWith(s)?1:t.t==='row'?4:t.key.includes(s)?2:3;
    const options=items.filter(t=>terms.every(term=>t.key.includes(term))).sort((a,b)=>rank(a)-rank(b));
    suggest(options.slice(0,32),options.length?options.length>32?'First 32 results · Type more to narrow':'Search results':'No results · Try a course code, name or ID');
  }
  q.oninput=q.onfocus=search;
  q.onkeydown=e=>{
    if(e.key==='Escape')dismiss();
    if(!menu.length)return;
    if(e.key==='Enter'){e.preventDefault();e.stopPropagation();openTarget(menu[Math.max(0,selected)]);return}
    if(['ArrowDown','ArrowUp'].includes(e.key)){
      e.preventDefault();selected=Math.max(0,Math.min(menu.length-1,selected+(e.key==='ArrowDown'?1:-1)));
      for(const b of results.querySelectorAll('[data-item]')){
        b.setAttribute('aria-selected',String(+b.dataset.item===selected));if(+b.dataset.item===selected)b.scrollIntoView({block:'nearest'});
      }
    }
  };
  document.addEventListener('pointerdown',e=>{if(!e.target.closest('#find')&&!results.hidden)dismiss()});
  document.addEventListener('keydown',e=>{
    if(document.querySelector('dialog[open]')||e.target.matches('input, select'))return;
    if(e.key==='/'){e.preventDefault();q.focus()}
    if(e.key==='Escape'){if(!results.hidden)dismiss();else if(history.length)goBack()}
  });
  $('export').onclick=()=>{
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob(['\uFEFF',exportText(exportRows,idx)],{type:'text/csv;charset=utf-8'}));
    a.download='Lamar-Fall-2026-comparison.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),20000);
  };
  $('home').onclick=reset;$('gaps').onclick=review;
  $('map').onclick=()=>switchView('map');$('list').onclick=()=>switchView('list');
  $('done').onclick=()=>$('inspect').close();
  window.addEventListener('resize',()=>{if(view==='map')paint()});
  $('loading').hidden=true;reset();
}
if (typeof document!=='undefined'){
  $('sources').onclick=()=>$('method').showModal();
  $('close').onclick=()=>$('method').close();
  fetch('/studio-lamar-f26.json').then(r=>{if(!r.ok)throw Error('Data unavailable');return r.json()})
    .then(showData).catch(()=>{$('loading').hidden=false;$('loading').textContent='The map could not load. Refresh to retry.'});
}
