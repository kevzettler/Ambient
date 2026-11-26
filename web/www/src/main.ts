import "./style.css";

declare global {
    interface Window {
        audio_ctx: AudioContext | null;
        audio_params: AudioProcessorParams;
        audioStart: () => void;
        audioStop: () => void;
        setupAudio: () => void;
    }
}

async function URLFromFiles(files: string[]) {
    const promises = files.map((file) =>
        fetch(file).then((response) => response.text())
    );

    const texts = await Promise.all(promises);
    const text = texts.join("");
    const blob = new Blob([text], { type: "application/javascript" });
    return URL.createObjectURL(blob);
}

import audioProcessorUrl from "./audio_processor.ts?url";

async function setupAudio() {
    let audio_ctx = new AudioContext();
    audio_ctx.suspend();
    window.audio_ctx = audio_ctx;

    console.info(`Importing audio processor from ${audioProcessorUrl}`);
    let module = await URLFromFiles([audioProcessorUrl]);

    if (window.audio_ctx.audioWorklet === undefined) {
        console.error("No AudioWorklet.");
    } else {
        window.audio_ctx.audioWorklet.addModule(module).then(() => {
            let dataSAB = new SharedArrayBuffer(2048 * 4); // 4 is the byte lenth
            let pointerSAB = new SharedArrayBuffer(2 * 4);
            let writePtr = new Uint32Array(pointerSAB, 0, 1);
            let readPtr = new Uint32Array(pointerSAB, 4, 1);

            window.audio_params = {
                dataSAB,
                pointerSAB,
                writePtr,
                readPtr,
            };

            const n = new AudioWorkletNode(audio_ctx, "audio_processor", {
                processorOptions: {
                    dataSAB: dataSAB,
                    pointerSAB: pointerSAB,
                    writePtr: writePtr,
                    readPtr: readPtr,
                },
            });
            n.connect(audio_ctx.destination);
        });
    }
}

window.setupAudio = setupAudio;

window.audioStart = () => {
    if (window.audio_ctx) {
        window.audio_ctx.resume();
    }
};

window.audioStop = () => {
    if (window.audio_ctx) {
        window.audio_ctx.suspend();
    }
};

import { startGameRuntime, type GameSession } from './runtime/game-host';

const target = document.getElementById('instance-container')!;
const query = new URLSearchParams(location.search);
if (query.get('gameplayProfile') === '1') {
    const width = Number(query.get('profileWidth')), height = Number(query.get('profileHeight'));
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || height < 240 || width > 4096 || height > 4096) throw new Error('Invalid profiling dimensions');
    target.style.width = `${width / devicePixelRatio}px`; target.style.height = `${height / devicePixelRatio}px`;
}
const hosted = new URLSearchParams();
for (const key of ['package_id','version','deployment_id','max_players','context']) {
    const value = query.get(key); if (value) hosted.set(key,value);
}
const serverUrl = query.get('server_url') || (hosted.size ? `https://api.ambient.run/servers/ensure-running?${hosted}` : import.meta.env.VITE_AMBIENT_SERVER_URL || 'https://127.0.0.1:9000');
const certificateHex = import.meta.env.DEV && serverUrl === 'https://127.0.0.1:9000' ? import.meta.env.VITE_AMBIENT_CERT_SHA256 as string | undefined : undefined;
if (certificateHex && !/^[0-9a-f]{64}$/i.test(certificateHex)) throw new Error('Invalid local certificate pin');
const diagnostics = query.get('runtimeStats') === '1';
target.style.position = 'relative';
const notice = document.createElement('div'), message = document.createElement('span'), retry = document.createElement('button');
notice.style.cssText = 'position:absolute;z-index:10;inset:0;display:flex;align-items:center;justify-content:center;gap:12px;color:white;background:#1118;font:16px sans-serif';
retry.textContent = 'Retry'; retry.hidden = true; notice.append(message,retry); target.append(notice);
const stats = diagnostics ? document.createElement('pre') : undefined;
if (stats) { stats.style.cssText = 'position:absolute;z-index:5;right:0;top:0;color:white;background:#000b;padding:10px;font:12px monospace;pointer-events:none'; target.append(stats); }
let session: GameSession | undefined, previousFrames = 0, previousReport = 0;
const health = { simulation: {}, render: {} };
function launch() {
    notice.style.display = 'flex'; message.textContent = 'Joining game…'; retry.hidden = true;
    previousFrames = previousReport = 0; health.simulation = {}; health.render = {};
    if (stats) stats.textContent = 'Connecting…';
    try {
        session = startGameRuntime(target, {
            serverUrl, userId: query.get('userId'), diagnostics, allowVersionMismatch: import.meta.env.DEV,
            certificateHash: certificateHex ? Uint8Array.from(certificateHex.match(/../g)!,byte=>parseInt(byte,16)) : undefined,
            onEvent(data) {
                if (data.type === 'ready') notice.style.display = 'none';
                if (data.type === 'error') {
                    console.error('Game runtime:', data);
                    health.simulation = { type: 'stopped', predictionActive: false };
                    health.render = { type: 'stopped' };
                    notice.style.display = 'flex'; message.textContent = 'Connection interrupted.'; retry.hidden = false;
                }
                if (!stats) return;
                if (data.type === 'status') health.simulation = data;
                if (data.type === 'render-status') {
                    const now = performance.now();
                    data.rendersPerSecond = previousReport ? (data.frames-previousFrames)*1000/(now-previousReport) : undefined;
                    previousFrames = data.frames; previousReport = now; health.render = data;
                }
                stats.textContent = JSON.stringify(health,null,2);
            },
        });
    } catch (error) {
        console.error('Game startup:', error);
        message.textContent = error instanceof Error && error.message.includes('isolation') ? 'Browser isolation is required to start this game.' : 'Unable to start the game.';
        retry.hidden = false;
    }
}
retry.onclick = launch;
addEventListener('pageshow', event => { if (event.persisted) launch(); });
addEventListener('pagehide', () => session?.stop());
launch();
