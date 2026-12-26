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
function mapView(rows,c){
  const right=c.bs.slice().sort((a,b)=>a.section.localeCompare(b.section)),step=68;
  const anchor=r=>r.link||r.related[0]?.crn;
  const rank=r=>anchor(r)?right.findIndex(b=>b.crn===anchor(r)):right.length;
  const left=rows.filter(r=>r.id).sort((a,b)=>rank(a)-rank(b)||Number(!!b.link)-Number(!!a.link));
  const height=58+Math.max(left.length,right.length)*step;
  const y1=i=>64+i*step;
  const pos=right.map(b=>left.findIndex(r=>anchor(r)===b.crn));
  const y2=i=>pos.every(x=>x>=0)?y1(pos[i]):y1(i);
  let lines='',nodes='';
  const label=(x,y,text,size=13,color='#182744',weight=500)=>'<text x="'+x+'" y="'+y+'" font-size="'+size+'" font-weight="'+weight+'" fill="'+color+'">'+esc(text)+'</text>';
  const clip=(v,n)=>v.length>n?v.slice(0,n-1)+'…':v;
  function node(x,y,r,top,bottom,tag,color,light,key){
    const title=esc('Section '+r.section+' · '+top+' · '+bottom);
    return '<g class="node" data-key="'+key+'" role="button" tabindex="0" aria-label="'+title+'" transform="translate('+x+' '+(y-27)+')"><title>'+title+'</title><rect width="353" height="54" rx="10" fill="white" stroke="#cdd7e4"/><rect x="10" y="9" width="57" height="36" rx="7" fill="'+light+'"/><text text-anchor="middle" x="38" y="32" fill="'+color+'" font-weight="700" font-size="15">'+esc(r.section)+'</text>'+label(80,22,clip(top,24),14,'#112242',650)+label(80,40,clip(bottom,41),12,'#51657e')+label(289,21,tag,11,color,700)+'</g>';
  }
  left.forEach((r,i)=>{
    const y=y1(i);
    const edges=r.link?[r.link]:r.related.map(l=>l.crn);
    for(const id of edges){
      const target=y2(right.findIndex(x=>x.crn===id));
      if(edges.length===1)lines+='<circle cx="377" cy="'+y+'" r="4" fill="'+(r.link?'#149584':'#ca7d24')+'"/><circle cx="703" cy="'+target+'" r="4" fill="'+(r.link?'#149584':'#ca7d24')+'"/>';
      lines+='<path data-from="'+r.id+'" data-to="'+id+'" class="edge '+(r.link?'':'guess')+'" d="M377 '+y+' C535 '+y+' 545 '+target+' 703 '+target+'"/>';
    }
    if(!edges.length)lines+='<path d="M377 '+y+' h46" stroke="#d04a6c" stroke-width="1.6"/><circle cx="423" cy="'+y+'" r="4" fill="#c43256"/>'+label(437,y+4,'No public match',12,'#a12245',650);
    nodes+=node(24,y,r,r.instructor||'No name shown','ID '+r.id+'   ·   '+period(r.period),r.link?'Exact':edges.length?(r.why==='text'?r.related[0].fields.length+' fields':'Name'):'Gap',r.link?'#036d63':edges.length?'#9b5802':'#bb274e',r.link?'#dcf7f1':edges.length?'#fff2da':'#ffecf1','s'+r.id);
  });
  right.forEach((b,i)=>{nodes+=node(703,y2(i),b,b.primary||'Parent section','CRN '+b.crn+'   ·   '+b.campus+'   ·   p. '+b.page,b.crn==='13187'?'Gap':'','#3349be','#e9edff','b'+b.crn)});
  if(!right.length)nodes+=label(712,68,'No public schedule rows for this course',16,'#a12245',600);
  return '<div class="legend"><b>Section relationships</b><small>Solid green = exact &nbsp; · &nbsp; Dashed amber = possible &nbsp; · &nbsp; Red = no link</small></div><div class="graph"><svg font-family="Arial" viewBox="0 0 1080 '+height+'" aria-label="Concourse syllabi linked to Banner registration numbers">'+label(24,18,'CONCOURSE     /     '+left.length+' SYLLABI SHOWN',12,'#53647c',700)+label(703,18,'BANNER     /     '+right.length+' SCHEDULE ROWS',12,'#53647c',700)+lines+nodes+'</svg></div><div class="guide">Select a record to inspect the evidence. The right side always shows the full course schedule.</div>';
}
function compareView(rows){
  return '<div class="scroll"><table><thead><tr><th>Concourse · Syllabus</th><th>Banner · Schedule</th><th>Finding</th><th>Evidence</th></tr></thead><tbody>'+
    rows.map((r,i)=>'<tr data-i="'+i+'"><td>'+(r.id?'<b>Section '+esc(r.section)+'</b> &nbsp; '+esc(r.instructor||'Name not listed')+'<small>ID '+r.id+' · '+period(r.period)+'</small>':'No exact label')+'</td><td>'+(r.b?'<b>Section '+esc(r.section)+'</b> &nbsp; '+esc(r.b.primary||'Parent')+'<small>CRN '+r.link+' · '+meets(r.b)+'</small>':r.why==='absent'?'Course not listed':'Section not listed')+'</td><td>'+badge(r.why)+(r.repeated?'<small>Repeated label</small>':r.id==='80203'?'<small>Residency dates</small>':r.b?.teachers.length>1?'<small>Additional instructor</small>':'')+'</td><td>'+btn('Details ↗','data-open="'+i+'"')+'</td></tr>').join('')+'</tbody></table></div>';
}
function showData(data){
  const idx=indexData(data),{records,courses}=idx;
  const q=$('q'),mode=$('mode'),dept=$('dept'),unit=$('unit'),work=$('work');
  const options=(node,title,values)=>node.replaceChildren(new Option(title,''),...unique(values).sort().map(v=>new Option(v,v)));
  options(unit,'All colleges',records.map(r=>r.unit));
  const departments=()=>options(dept,'All departments',records.filter(r=>!unit.value||r.unit===unit.value).map(r=>r.dept));
  departments();
  const filters={'':'All findings',same:'Same sections',partial:'Different sections',absent:'Concourse-only courses',gaps:'All unpaired rows',extra:'Concourse only · 1,011',parent:'Banner only · 1',text:'Shared text · 530',name:'Name & dates · 15',other:'No clear link · 163',pair:'Exact sections · 1,761',team:'Other instructors · 56',date:'Residency dates · 1',zero:'Section 00 · 331',repeat:'Repeated labels · 105',missing:'No name shown · 366'};
  for(const [key,text] of Object.entries(filters))mode.add(new Option(text,key));
  let view='map',selected='ARTS-1301',page=0,rows=[],keys=[],subset=[],size=14;
  function inspect(r){
    $('caption').textContent=r.code+'   /   Section '+r.section;
    $('evidence').innerHTML=evidence(r,courses.get(r.code),idx);
    for(const button of $('evidence').querySelectorAll('[data-person]'))button.onclick=()=>{
      $('inspect').close();clear();q.value=button.dataset.person;refresh();
    };
    $('inspect').showModal();
    $('inspect').scrollTop=0;
  }
  function choose(code){
    selected=code;page=Math.floor(keys.indexOf(code)/size);
    view='compare';draw();work.scrollIntoView({block:'nearest'});
  }
  function draw(){
    const pos=keys.indexOf(selected);
    $('list').textContent=keys.length===courses.size?'All courses':'Course list';
    $('total').textContent=fmt(keys.length)+' course'+(keys.length===1?'':'s')+'   ·   '+fmt(rows.length)+' comparison rows';
    $('export').disabled=!rows.length;
    for(const id of ['map','list','compare']) $(id).setAttribute('aria-pressed',String(id===view));
    for(const b of document.querySelectorAll('[data-filter]'))b.setAttribute('aria-pressed',String(b.dataset.filter===mode.value));
    if(!rows.length){work.innerHTML='<p id="empty">No matching records. Try another search or reset the filters.</p>';return}
    if(view==='list'){
      work.innerHTML='<div class="scroll"><table><thead><tr><th>Course</th><th>Department</th><th>Syllabi</th><th>Banner</th><th>Section lists</th><th>Unpaired</th></tr></thead><tbody>'+
      keys.slice(page*size,page*size+size).map(code=>{
        const c=courses.get(code);
        return '<tr data-code="'+esc(code)+'"><td>'+btn(code,'data-course="'+esc(code)+'"')+'<small>'+esc(c.title)+'</small></td><td>'+esc(c.dept)+'</td><td>'+c.count+'</td><td>'+c.bs.length+'</td><td>'+badge(c.status)+'</td><td>'+c.gaps+'</td></tr>';
      }).join('')+'</tbody></table></div><div class="pager"><button id="prev" '+(page===0?'disabled':'')+'>← Previous</button><span>Full course counts · '+(page+1)+' / '+Math.ceil(keys.length/size)+'</span><button id="next" '+((page+1)*size>=keys.length?'disabled':'')+'>Next →</button></div>';
      for(const row of work.querySelectorAll('[data-code]'))row.onclick=()=>choose(row.dataset.code);
    }else{
      const c=courses.get(selected);
      subset=rows.filter(r=>r.code===selected);
      const np=c.rows.filter(r=>r.why==='pair').length;
      const rest=c.rows.filter(r=>!r.b),overlap=rest.filter(r=>r.why==='text').length;
      const why=!c.bs.length?'No public Banner rows. Check offering status and visibility.':
        !c.gaps?'Every section label appears in both sources.':
        np+' exact '+(np===1?'match':'matches')+' · '+rest.length+' unpaired '+(rest.length===1?'syllabus':'syllabi')+
        (c.bs.length>np?' · 1 unpaired Banner row':'')+(overlap?' · '+overlap+' with shared text':'');
      work.innerHTML='<div class="courseHead"><div><div class="trail">'+btn(c.unit,'id="selectUnit"')+' › '+btn(c.dept,'id="selectDept"')+'</div><h2><span>'+esc(selected)+'</span>'+esc(c.title)+'</h2><p class="subline">'+esc(why)+'</p></div><div class="actions">'+(subset.length<c.rows.length?btn('Show full course','id="full"','simple'):'')+btn('←','id="prev" aria-label="Previous course" '+(pos===0?'disabled':''),'')+'<span class="dim">'+(pos+1)+' / '+fmt(keys.length)+'</span>'+btn('→','id="next" aria-label="Next course" '+(pos===keys.length-1?'disabled':''),'')+'</div></div>'+
        (view==='map'?mapView(subset,c):'<div class="legend"><b>'+c.count+' syllabi · '+c.bs.length+' Banner rows · '+c.gaps+' unpaired</b><small>'+subset.length+' rows shown · Select a row for the source evidence</small></div>'+compareView(subset));
      $('selectUnit').onclick=()=>{clear();unit.value=c.unit;departments();refresh()};
      $('selectDept').onclick=()=>{clear();dept.value=c.dept;refresh()};
      if($('full'))$('full').onclick=()=>{clear();q.value=selected;refresh(view)};
      for(const tr of work.querySelectorAll('[data-i]'))tr.onclick=()=>inspect(subset[+tr.dataset.i]);
      for(const n of work.querySelectorAll('.node')){
        const key=n.dataset.key,id=key.slice(1),left=key[0]==='s';
        n.onclick=()=>inspect(c.rows.find(r=>left?r.id===id:r.link===id));
        n.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();n.onclick()}};
        n.onmouseenter=n.onfocus=()=>{
          for(const path of work.querySelectorAll('.edge')){
            const on=(left?path.dataset.from:path.dataset.to)===id;
            path.classList.toggle('active',on);path.classList.toggle('dimmed',!on);
          }
        };
        n.onmouseleave=n.onblur=()=>{for(const path of work.querySelectorAll('.edge'))path.classList.remove('active','dimmed')};
      }
    }
    for(const [id,delta] of [['prev',-1],['next',1]])$(id).onclick=()=>{
      if(view==='list'){page+=delta;selected=keys[page*size];work.scrollIntoView({block:'start'})}
      else {selected=keys[pos+delta];page=Math.floor((pos+delta)/size)}
      draw();
    };
  }
  function refresh(target='list',preferred=''){
    rows=filterRows(records,mode.value,q.value,unit.value,dept.value);
    keys=unique(rows.map(r=>r.code)).sort();
    selected=keys.includes(preferred)?preferred:keys[0];
    view=keys.length===1&&target==='list'?'compare':target;
    page=Math.max(0,Math.floor(keys.indexOf(selected)/size));draw();
  }
  function clear(){q.value=mode.value=unit.value='';departments()}
  q.oninput=()=>refresh();
  unit.onchange=()=>{departments();refresh()};
  dept.onchange=mode.onchange=()=>refresh();
  $('reset').onclick=()=>{clear();refresh('map','ARTS-1301')};
  for(const b of document.querySelectorAll('[data-filter]'))b.onclick=()=>{const same=mode.value===b.dataset.filter;clear();if(!same)mode.value=b.dataset.filter;refresh()};
  for(const id of ['list','compare','map'])$(id).onclick=()=>{view=id;draw()};
  $('done').onclick=()=>$('inspect').close();
  $('export').onclick=()=>{
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob(['\uFEFF',exportText(rows,idx)],{type:'text/csv;charset=utf-8'}));
    link.download='Lamar-Fall-2026-comparison.csv';link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),20000);
  };
  $('app').hidden=false;$('loading').hidden=true;
  refresh('map','ARTS-1301');
}
if (typeof document!=='undefined'){
  $('sources').onclick=()=>$('method').showModal();
  $('close').onclick=()=>$('method').close();
  fetch('/studio-lamar-f26.json').then(r=>{if(!r.ok)throw Error('Data unavailable');return r.json()})
    .then(showData).catch(()=>{$('app').hidden=true;$('loading').hidden=false;$('loading').textContent='Could not open the snapshot. Refresh to retry.'});
}
