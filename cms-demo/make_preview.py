# Builds cms-demo/_preview.html = the REAL index.html, but talking to the FAKE server (fake-sb.js + mock-data.js).
# No network, no keys, no real customers. Run:  python cms-demo/make_preview.py  then serve the repo folder
# (python -m http.server 8000) and open http://localhost:8000/cms-demo/_preview.html
import pathlib, re
root = pathlib.Path(__file__).resolve().parent.parent
s = (root / "index.html").read_text(encoding="utf-8")
# 1) swap the real Supabase client for the fake one
s, n = re.subn(r'const SB = supabase\.createClient\([^;]*\);', 'const SB = FAKE_SB;', s, count=1)
assert n == 1, "Supabase client line not found"
# 2) load the fake data + fake server right after supabase-js (before the dashboard code)
shim = r"""<script src="mock-data.js"></script>
<script>/* preview only: 3 invented customers who finished Round 1, so the 📧 Round 2 view has something to show */
(function(){ const M=MOCK, ago=(d,h=0)=>new Date(Date.now()-d*864e5-h*36e5).toISOString(), D=d=>new Intl.DateTimeFormat("he-IL",{day:"2-digit",month:"2-digit",year:"numeric"}).format(new Date(Date.now()+d*864e5)).replace(/\//g,".");
  let id=90000; [[0,20],[1,9],[2,30]].forEach(([k,s4],n)=>{ const c=M.cases[M.cases.length-1-k]; if(!c) return;
    Object.assign(c,{ paid_amount:0, status:"נשלחה הודעה", email:c.email||"r2demo"+n+"@example.com", letter_path:c.letter_path||"mock/"+c.phone+".pdf", email_status:"תזכורת אחרונה נשלחה" });
    M.messages=M.messages.filter(m=>m.phone!==c.phone);
    [1,2,3,4].forEach(st=>M.messages.push({id:++id,phone:c.phone,stage:st,channel:"email",to:c.email,subject:"",body:"",due:D(-s4),status:"delivered",error:null,at:ago(s4+[11,8,3,0][st-1],-1)}));
    if(s4>=20){ const r1=s4-7; [1,2,3,4].filter(st=>r1>=[0,3,8,11][st-1]).forEach(st=>M.messages.push({id:++id,phone:c.phone,stage:st,round:2,channel:"email",to:c.email,subject:"",body:"",due:D(14-r1),status:"delivered",error:null,at:ago(r1-[0,3,8,11][st-1],-1)})); }
  }); })();</script>
<script>/* preview only: invented WhatsApp sends on 3 mock customers */
(function(){ const M=MOCK, ago=d=>new Date(Date.now()-d*864e5).toISOString(); let id=95000;
  M.cases.slice(0,3).forEach((c,i)=>{ c.wa_status=["נשלחה הודעה","נשלחה הודעה","נשלח מכתב התראה"][i];
    [[1,[1,4,9][i]],[2,[0,1,6][i]],[3,[null,null,1][i]]].filter(([s,d])=>d!==null && (s<2||i>0) && (s<3||i>1)).forEach(([s,d])=>M.messages.push({id:++id,phone:c.phone,stage:s,channel:"wa",to:c.phone,subject:"smiley_stage_"+s,body:"",due:"",status:i===1&&s===2?"failed":"delivered",error:i===1&&s===2?"וואטסאפ: המספר לא בוואטסאפ / לא יכול לקבל הודעות":null,at:ago(d)})); }); })();</script>
<script src="fake-sb.js"></script>
<script>/* preview: main switches live in memory; everything else answered by fake-sb.js */
(function(){ const SW=[{channel:"email",is_on:true},{channel:"sms",is_on:false},{channel:"email_r2",is_on:true},{channel:"wa",is_on:true}], f=FAKE_SB.from;
  FAKE_SB.from = t => t === "cms_switches" ? { select:()=>({ then:(ok,bad)=>Promise.resolve({data:SW.map(x=>({...x})),error:null}).then(ok,bad) }) } : f(t);
  const r=FAKE_SB.rpc; FAKE_SB.rpc=(n,a)=>{ if(n==="cms_set_switch"){ const x=SW.find(y=>y.channel===a.p_channel); if(x) x.is_on=!!a.p_on; } return r(n,a); };
})();</script>
"""
i = s.index("\n", s.index("supabase-js@")) + 1
s = s[:i] + shim + s[i:]
s = s.replace("<title>", "<title>[תצוגה מקדימה · נתונים מדומים] ", 1)
(root / "cms-demo" / "_preview.html").write_text(s, encoding="utf-8", newline="")
print("wrote cms-demo/_preview.html")
