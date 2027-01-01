window.harness = { async run() {
  const out=[];
  for(const blocked of [true,false]) {
    const a=`/fixture/home-ask/${blocked}/a/Team`, b=`/fixture/home-ask/${blocked}/b/Team`;
    for(const [mode,workspace] of [["send",a],["keep",a],["isolate",b],["revisit",a]]) {
      const frame=document.createElement("iframe");frame.width="1200";frame.height="850";
      frame.src="/test/browser/pilot-home-ask-shell.html?"+new URLSearchParams({blocked:blocked?"1":"0",mode,workspace});
      document.getElementById("fixture").append(frame);
      let result;const end=Date.now()+12000;
      while(Date.now()<end) { result=frame.contentWindow.fixtureResult; if(result)break; await new Promise(r=>setTimeout(r,30)); }
      if(result) for(const c of result)out.push({...c,name:`${blocked?"blocked":"normal"} / ${mode}: ${c.name}`});
      else out.push({name:`${blocked?"blocked":"normal"} / ${mode}: fixture result`,ok:false,detail:frame.contentDocument?.body?.textContent?.slice(0,300)});
      frame.remove();
    }
  }
  return out;
} };
