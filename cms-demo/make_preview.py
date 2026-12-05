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
shim = """<script src="mock-data.js"></script><script src="fake-sb.js"></script>
<script>/* preview: main switches live in memory; everything else answered by fake-sb.js */
(function(){ const SW=[{channel:"email",is_on:true},{channel:"sms",is_on:false}], f=FAKE_SB.from;
  FAKE_SB.from = t => t === "cms_switches" ? { select:()=>({ then:(ok,bad)=>Promise.resolve({data:SW.map(x=>({...x})),error:null}).then(ok,bad) }) } : f(t);
  const r=FAKE_SB.rpc; FAKE_SB.rpc=(n,a)=>{ if(n==="cms_set_switch"){ const x=SW.find(y=>y.channel===a.p_channel); if(x) x.is_on=!!a.p_on; } return r(n,a); };
})();</script>
"""
i = s.index("\n", s.index("supabase-js@")) + 1
s = s[:i] + shim + s[i:]
s = s.replace("<title>", "<title>[תצוגה מקדימה · נתונים מדומים] ", 1)
(root / "cms-demo" / "_preview.html").write_text(s, encoding="utf-8", newline="")
print("wrote cms-demo/_preview.html")
