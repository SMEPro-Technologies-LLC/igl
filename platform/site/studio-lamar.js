// Fall 2026 is one snapshot. A syllabus ID identifies a listing, never a Banner section.
const fold = s => s.normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const unique = values => [...new Set(values)].sort();
const fmt = n => n.toLocaleString('en-US');
const group = (rows, key) => {
  const groups = new Map();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k,[]);
    groups.get(k).push(r);
  }
  return groups;
};
const reasons = {
  unmatched:'No public schedule match', repeated:'Repeated section label',
  instructor:'Instructor not shown', different:'Instructor names differ',
  title:'Multiple course titles', unit:'No college designated', placeholder:'Placeholder title'
};
const url = id => 'https://lamar.campusconcourse.com/view_syllabus?course_id=' + id;
export function indexData(data) {
  const rows = data.listings.map(([id,title,code,section,name,college,dept]) =>
    ({id,title,code,section,name,college,dept,flags:new Map()}));
  const byID = group(rows,r=>r.id);
  if (byID.size!==rows.length || rows.some(r=>!/^\d+$/.test(r.id))) throw Error('Check syllabus IDs');
  const courses = group(rows,r=>r.code);
  const names = group(rows.filter(r=>r.name),r=>r.name);
  const sections = group(rows,r=>r.code+' '+r.section);
  const searches = new Map(data.publicSearches.map(s=>[s.code,s]));
  for (const r of rows) {
    const peers = sections.get(r.code+' '+r.section);
    const titles = unique(peers.map(x=>x.title));
    r.schedule = searches.get(r.code);
    r.match = r.schedule?.results.find(x=>x[0]===r.section);
    if (r.schedule && !r.match) r.flags.set('unmatched','No row had this section label in the public search. Check alternate labels, dates or combined sections before drawing conclusions.');
    if (peers.length>1) r.flags.set('repeated','This code and section appear under '+peers.length+' syllabus IDs. Check whether these records serve different groups.');
    if (!r.name) r.flags.set('instructor','Concourse search shows no name. Open the syllabus to check for an instructor.');
    if (r.match && r.name && fold(r.match[2])!==fold(r.name)) r.flags.set('different','Compare the instructor listed on each source. Names may use different formats.');
    if (titles.length>1) r.flags.set('title','This course and section label have '+titles.length+' titles. Check for abbreviations or different topics.');
    if (r.college==='No College Designated') r.flags.set('unit','The listing has no designated college. This can be intentional.');
    if (/^dummy course\b/i.test(r.title)) r.flags.set('placeholder','The public title suggests an administrative record. Confirm its purpose before counting classes.');
    r.text = fold([r.id,r.title,r.code,r.code.replace('-',''), 'section', r.section,r.name,r.college,r.dept,
      r.match ? 'CRN '+r.match[1]+' '+r.match[2] : ''].join(' '));
  }
  return {rows,courses,names,sections};
}
export function select(rows,{query='',college='',dept='',check='',name=''}) {
  const normalized=fold(query).replace(/^art 1301\b/,'arts 1301').replace(/^accounting 2301\b/,'acct 2301');
  const code=/^(?:section|id|crn) /.test(normalized)?null:normalized.match(/^([a-z]{2,8}) ?(\d{4})(?: |$)/);
  const exact=code && (code[1]+'-'+code[2]).toUpperCase();
  const words=normalized.slice(code ? code[0].length : 0).split(' ');
  return rows.filter(r=>(!exact||r.code===exact)&&(!college||college===r.college)&&(!dept||dept===r.dept)&&(!name||name===r.name)&&
    (!check || (check==='review' ? r.flags.size : check==='checked' ? r.schedule : check==='matched' ? r.match : r.flags.has(check))) &&
    words.every(w=>r.text.includes(w)));
}
export function exportText(rows) {
  const lines = [['Term','Snapshot','College or unit','Department','Course','Title','Section label','Instructor in listing','Syllabus ID','Concourse','Schedule comparison','CRN','Banner instructor','Review reasons']];
  for (const r of rows) lines.push(['Fall 2026','2026-12-26',r.college,r.dept,r.code,r.title,r.section,r.name,r.id,url(r.id),
    r.match?'Label matched':r.schedule?'No label match':'Not checked',r.match?.[1]||'',r.match?.[2]||'',[...r.flags.keys()].map(k=>reasons[k]).join(' / ')]);
  return lines.map(line=>line.map(value=>'"'+(/^[\s]*[=+@-]/.test(value)?"'":'')+value.replaceAll('"','""')+'"').join(',')).join('\r\n');
}
const $ = id=>document.getElementById(id);
function el(tag,txt='',cls='') {
  const item = document.createElement(tag);
  item.textContent = txt;
  item.className = cls;
  return item;
}
function button(txt,cls,fn,active) {
  const b=el('button',txt,cls);
  b.onclick=fn;
  if (active!==undefined) b.setAttribute('aria-pressed',String(active));
  return b;
}
function external(txt,href,cls='') {
  const link=el('a',txt,cls);
  Object.assign(link,{href,target:'_blank',rel:'noopener'});
  return link;
}
function showData(data) {
  const {rows,courses,names,sections}=indexData(data);
  const stats=(n,label)=>fmt(n)+' '+label+(n===1?'':'s');
  const size=8;
  let filtered, groups, page=0, current, exactName='';
  const q=$('q'),college=$('college'),dept=$('dept'),check=$('check');
  $('stats').textContent=[stats(unique(rows.map(r=>r.dept)).length,'department'),stats(courses.size,'course code'),stats(rows.length,'public syllabus listing')].join('  ·  ');
  const options=(node,title,values)=>node.replaceChildren(new Option(title,''),...unique(values).map(v=>new Option(v,v)));
  options(college,'All colleges & units',rows.map(r=>r.college));
  const departments=()=>options(dept,'All departments',rows.filter(r=>!college.value||r.college===college.value).map(r=>r.dept));
  departments();
  check.add(new Option('All records',''));
  for (const [k,v] of Object.entries({review:'Flagged for review',...reasons,checked:'Schedule checked',matched:'Schedule matched'})) {
    check.add(new Option(v+' ('+fmt(select(rows,{check:k}).length)+')',k));
  }
  for(const s of data.publicSearches) {
    $('coverage').append(button(s.code+' · '+courses.get(s.code).length+' syllabi / '+s.results.length+' schedule rows →','light',()=>{
      $('about').close();pivot({query:s.code});
    }));
  }
  function pivot({query='',unit='',department='',name='',id=''}={}) {
    q.value=query||name;
    exactName=name;
    college.value=unit;
    departments();
    dept.value=department;
    check.value='';
    refresh(id);
    $('result').scrollIntoView({block:'nearest'});
  }
  function refresh(id='') {
    filtered=select(rows,{query:q.value,college:college.value,dept:dept.value,check:check.value,name:exactName});
    groups=[...group(filtered,r=>r.code)].sort(([a],[b])=>a.localeCompare(b));
    current=filtered.find(r=>r.id===id)||groups[0]?.[1][0];
    page=Math.max(0,Math.floor(groups.findIndex(([code])=>code===current?.code)/size));
    const flagged=filtered.filter(r=>r.flags.size).length;
    $('result').textContent=stats(groups.length,'code')+' · '+stats(filtered.length,'listing')+' · '+fmt(flagged)+' flagged'+(exactName?' · Exact name':'');
    $('csv').disabled=!current;
    $('empty').hidden=!!current;
    $('panes').hidden=!current;
    if (current) {
      draw();
      const selected=$('courses').querySelector('[aria-pressed=true]');
      $('courses').scrollTop=selected.getBoundingClientRect().top-$('courses').getBoundingClientRect().top+$('courses').scrollTop-62;
    }
  }
  function rail() {
    $('pages').textContent=(page+1)+' / '+Math.ceil(groups.length/size);
    $('prev').disabled=!page;
    $('next').disabled=(page+1)*size>=groups.length;
    const scroll=$('courses').scrollTop;
    $('courses').replaceChildren();
    for (const [code,list] of groups.slice(page*size,page*size+size)) {
      const b=button('','pick',()=>{
        current=list[0];draw();
        $('graph').focus({preventScroll:true});
        $('graph').scrollIntoView({block:'nearest'});
      },current.code===code);
      const row=el('div','','flex');
      const n=list.filter(r=>r.flags.size).length;
      row.append(el('b',code),el('span',n?n+' flagged':stats(list.length,'listing'),n?'tag':'muted'));
      b.append(row,el('span',list[0].title,'title'));
      $('courses').append(b);
    }
    $('courses').scrollTop=scroll;
  }
  function draw() {
    rail();
    const r=current, tree=$('tree'), all=courses.get(r.code);
    const list=filtered.filter(x=>x.code===r.code).sort((a,b)=>a.section.localeCompare(b.section)||a.id.localeCompare(b.id));
    $('scope').textContent=list.length+' of '+all.length+' listings';
    const path=el('div','','path'), root=el('div','','root');
    path.append(button(r.college,'',()=>pivot({unit:r.college,id:r.id})),el('span','›'),
      button(r.dept,'',()=>pivot({unit:r.college,department:r.dept,id:r.id})));
    root.append(button(r.code+' · Show all ↗','',()=>pivot({query:r.code,id:r.id})),el('h3',r.title),
      el('small',r.schedule?stats(all.length,'syllabus record')+' · '+stats(r.schedule.results.length,'public schedule result'):'Public schedule not checked'));
    tree.replaceChildren(path,root);
    for (const item of list) {
      const branch=el('div','','branch');
      const choice=button('','choice',()=>{
        current=item;
        for (const b of tree.querySelectorAll('.choice')) b.setAttribute('aria-pressed',String(b===choice));
        path.firstChild.textContent=item.college;
        path.lastChild.textContent=item.dept;
        path.firstChild.onclick=()=>pivot({unit:item.college,id:item.id});
        path.lastChild.onclick=()=>pivot({unit:item.college,department:item.dept,id:item.id});
        root.querySelector('h3').textContent=item.title;
        root.firstChild.onclick=()=>pivot({query:item.code,id:item.id});
        details(item);
        if (matchMedia('(max-width:1080px)').matches) $('record').focus();
      },r===item);
      const line=el('div','','flex');
      line.append(el('b','Section '+item.section));
      if(item.flags.size) line.append(el('span',stats(item.flags.size,'flag'),'tag'));
      choice.append(line,el('small','ID '+ item.id+(item.match?' · CRN '+item.match[1]:'')));
      const who=el('div','','who');
      if(item.name) who.append(button(item.name,'name',()=>pivot({name:item.name,id:item.id})),el('small',stats(names.get(item.name).length,'listing')+' by name ↗'));
      else who.append(el('span','No name shown','muted'));
      branch.append(choice,who);
      tree.append(branch);
    }
    tree.scrollTop=0;
    const active=tree.querySelector('[aria-pressed=true]');
    if(active.getBoundingClientRect().bottom>tree.getBoundingClientRect().bottom) tree.scrollTop=active.getBoundingClientRect().top-tree.getBoundingClientRect().top-12;
    details(r);
  }
  function details(r) {
    const panel=$('record'), detail=el('div','','detail'),head=el('div','','flex pad');
    head.append(el('h2','Record details'),el('span','ID '+r.id));
    detail.append(el('div',r.code+'  /  Section '+r.section,'label'),el('h2',r.title),el('p',r.name||'No instructor in search listing'),
      external('Open syllabus ↗',url(r.id),'button'));
    const box=el('div','','box');
    box.append(el('b','Public Banner search'));
    if (r.schedule) {
      const s=r.schedule;
      box.append(el('p','Fall 2026 · '+s.subject+' '+s.number+' · '+s.results.length+' results'));
      if(r.match) box.append(el('p','Section '+r.match[0]+' · CRN '+r.match[1]+' · '+r.match[2]));
      else box.append(el('p','Returned sections '+s.results.map(x=>x[0]).join(', ')+'.'));
      box.append(external('Repeat search ↗','https://infosysss.lamar.edu/StudentRegistrationSsb/ssb/term/termSelection?mode=search','link'));
    } else box.append(el('p','Not checked for this course.'));
    detail.append(box,el('h3',r.flags.size?'Review flags':'No flags in the checks run'));
    for(const [k,message] of r.flags) {
      const card=el('div','','box warn');
      card.append(el('b',reasons[k]),el('p',message));
      if(k==='repeated') for(const peer of sections.get(r.code+' '+r.section)) {
        if(peer!==r) card.append(button('Compare ID '+peer.id+' →','link',()=>pivot({query:r.code,id:peer.id})));
      }
      if(k==='title') card.append(el('p',unique(sections.get(r.code+' '+r.section).map(x=>x.title)).join(' / ')));
      detail.append(card);
    }
    detail.append(button('How were these checked?','link',()=>$('about').showModal()));
    panel.replaceChildren(head,detail);
  }
  $('gaps').onclick=()=>{
    q.value=exactName=college.value='';
    departments();
    check.value='unmatched';
    refresh();
  };
  $('reset').onclick=()=>pivot({id:'77741'});
  q.oninput=()=>{exactName='';refresh()};
  college.onchange=()=>{departments();refresh()};
  dept.onchange=check.onchange=()=>refresh();
  for(const [id,delta] of [['prev',-1],['next',1]]) $(id).onclick=()=>{
    page+=delta; current=groups[page*size][1][0]; draw(); $('courses').scrollTop=0;
  };
  $('csv').onclick=()=>{
    const a=el('a');
    a.href=URL.createObjectURL(new Blob(['\uFEFF',exportText(filtered)],{type:'text/csv;charset=utf-8'}));
    a.download='lamar-fall-2026.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  };
  $('gaps').textContent='Review '+select(rows,{check:'unmatched'}).length+' unmatched listings →';
  $('workspace').hidden=false;
  refresh('77741');
}
if (typeof document!=='undefined') {
  $('sources').onclick=()=>$('about').showModal();
  $('close').onclick=()=>$('about').close();
  fetch('/studio-lamar-f26.json').then(r=>{if(!r.ok)throw Error('Index unavailable');return r.json()})
    .then(showData).catch(()=>{$('workspace').hidden=true;$('stats').textContent='The course index could not load. Refresh or open Sources & coverage.'});
}
