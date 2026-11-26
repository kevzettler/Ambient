import { summarizeFrameBudget } from '../worker-probe/telemetry';
const params = new URLSearchParams(location.search), roots = Number(params.get('roots') ?? 16);
const sample = document.querySelector<HTMLButtonElement>('#sample')!, exportButton = document.querySelector<HTMLButtonElement>('#export')!;
const progress = document.querySelector<HTMLElement>('#progress')!, status = document.querySelector<HTMLElement>('#status')!;
const samples: any[] = [];
let running = false, cancelled = false;
function series(samplesMs: number[]) {
    const sorted = samplesMs.slice().sort((a,b)=>a-b);
    return { samplesMs, p99: sorted[Math.min(sorted.length-1,Math.floor(sorted.length*.99))] ?? 0, max: sorted[sorted.length-1] ?? 0, budget:summarizeFrameBudget(samplesMs) };
}
try {
    if (!Number.isInteger(roots) || roots<1 || roots>256) throw new Error('roots must be 1..256');
    const wasm = await import('ambient_web');
    const fixture = await wasm.LegacyFixture.create(document.querySelector<HTMLElement>('#scene')!, roots);
    const canvas = document.querySelector<HTMLCanvasElement>('#scene canvas')!;
    status.textContent = `${roots} static cubes; native health/energy HUD; ${canvas.width}x${canvas.height} px; devicePixelRatio ${devicePixelRatio}. Warm up before sampling.\nFull App + ClientGameState callback timing; display presentation unmeasured.`;
    progress.textContent = 'Warming for 10s…';
    setTimeout(()=>{ sample.disabled=false; progress.textContent='Ready'; },10000);
    sample.onclick=()=>{
        if(running) return;
        running=true; cancelled=false; sample.disabled=true; exportButton.disabled=true; progress.textContent='Measuring 15s…';
        const size=[canvas.width,canvas.height]; fixture.begin();
        setTimeout(()=>{
            try {
                const raw=fixture.finish();
                if(cancelled || document.hidden || canvas.width!==size[0] || canvas.height!==size[1]) throw new Error('Visibility or dimensions changed; sample discarded');
                samples.push({frames:raw.frames,presentCalls:raw.present_calls,seconds:raw.seconds,execution:series(raw.intervals_ms),callbackCpu:series(raw.cpu_ms)});
                document.querySelector<HTMLElement>('#samples')!.textContent=JSON.stringify(samples.map(r=>({frames:r.frames,presentCalls:r.presentCalls,seconds:r.seconds,callbackHz:r.execution.budget.callbackHz,executionP99Ms:r.execution.p99,executionMaxMs:r.execution.max,cpuP99Ms:r.callbackCpu.p99})),null,2);
                progress.textContent='Complete. Allow 5s recovery.';
            } catch(error) {progress.textContent=String(error);}
            running=false; exportButton.disabled=!samples.length; setTimeout(()=>{sample.disabled=false;},5000);
        },15000);
    };
    exportButton.onclick=()=>{
        const data={schemaVersion:1,pipeline:'legacy-app-client-game-state',fixture:'static-cubes-native-hud-v1',roots,dimensions:{width:canvas.width,height:canvas.height},devicePixelRatio,userAgent:navigator.userAgent,measurement:'actual App event-loop callback intervals; CPU sums original App systems including ClientGameState and outer renderer; excludes event-loop bookkeeping; present calls are not display presentation',samples};
        const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
        const link=document.createElement('a');link.href=url;link.download='ambient-legacy-fixture-results.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    };
    document.addEventListener('visibilitychange',()=>{if(running)cancelled=true;});
    window.addEventListener('resize',()=>{if(running)cancelled=true;});
} catch(error) {progress.textContent=String(error);}
