import { denyGpuRequests } from './gpu-policy';
import { createGameInput, GameInputProducer, GAME_KEYS } from './game-input';
import { createBuffers } from '../worker-probe/triple-buffer';
import { GAME_VERSION, GAME_FLOATS } from './game-protocol';

export interface GameOptions {
    serverUrl: string;
    userId?: string | null;
    certificateHash?: Uint8Array;
    allowVersionMismatch?: boolean;
    diagnostics?: boolean;
    onEvent?: (event: any) => void;
}
export interface GameSession {
    canvas: HTMLCanvasElement;
    stop(): void;
    capture(id: number): void;
    inspect(): void;
    applyWorldDiff(diff: unknown): void;
}
const sessions = new WeakMap<HTMLElement, GameSession>();

/** Browser host only: DOM input/control. Networking/guests and GPU execution
 * have independent owners; the default client never starts the old App. */
export function startGameRuntime(container: HTMLElement, options: GameOptions): GameSession {
    if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
        throw new Error('The game requires cross-origin isolation (COOP/COEP headers).');
    }
    sessions.get(container)?.stop();
    container.querySelector('.ambient-game-canvas')?.remove();
    const canvas = document.createElement('canvas');
    canvas.className = 'ambient-game-canvas'; canvas.tabIndex = 0;
    canvas.style.cssText = 'display:block;width:100%;height:100%;outline:none';
    container.append(canvas);
    let stopped = false, renderStarted = false;
    let left = 0, top = 0, cssWidth = 0, cssHeight = 0, width = 0, height = 0;
    const bounds = () => {
        const rect = container.getBoundingClientRect();
        left = rect.left; top = rect.top; cssWidth = rect.width; cssHeight = rect.height;
        return { width: Math.max(1, Math.round(rect.width * devicePixelRatio)), height: Math.max(1, Math.round(rect.height * devicePixelRatio)) };
    };
    const initial = bounds(); width = initial.width; height = initial.height;
    canvas.width = width; canvas.height = height;
    const offscreen = canvas.transferControlToOffscreen();
    const buffers = createBuffers(GAME_FLOATS), channel = new MessageChannel();
    const input = createGameInput(), producer = new GameInputProducer(input);
    producer.focus(!document.hidden && document.hasFocus());
    const events = new AbortController(), eventOptions = { signal: events.signal };
    const render = new Worker(new URL('./game-render.worker.ts', import.meta.url), { type: 'module' });
    let simulation: Worker;
    try { simulation = new Worker(new URL('./game-simulation.worker.ts', import.meta.url), { type: 'module' }); }
    catch (error) { render.terminate(); channel.port1.close(); channel.port2.close(); canvas.remove(); throw error; }
    let captureActive = false, captureInvalid: string | undefined;
    const report = (data: any) => options.onEvent?.(data);
    const stop = () => {
        if (stopped) return;
        stopped = true; producer.focus(false); events.abort(); observer.disconnect();
        simulation.terminate(); render.terminate(); channel.port1.close(); channel.port2.close();
        if (sessions.get(container) === session) sessions.delete(container);
    };
    const fail = (message: string) => { stop(); report({ type: 'error', message }); };
    denyGpuRequests(navigator, 'main', fail);
    const receive = ({ data }: MessageEvent) => {
        if (stopped) return;
        if (data.type === 'connected') {
            if (renderStarted) { fail('Duplicate simulation connection'); return; }
            renderStarted = true;
            render.postMessage({ type: 'init', version: GAME_VERSION, diagnostics: !!options.diagnostics,
                canvas: offscreen, buffers, lifecyclePort: channel.port1, contentBaseUrl: data.contentBaseUrl }, [offscreen, channel.port1]);
            simulation.postMessage({ type: 'resize', width, height });
            render.postMessage({ type: 'resize', width, height });
        }
        if (data.type === 'capture-result') {
            data.invalidReason = captureInvalid; captureActive = false;
            simulation.postMessage({ type: 'capture-end', id: data.id });
        }
        if (data.type === 'error' || data.type === 'stopped') stop();
        report(data);
    };
    simulation.onmessage = render.onmessage = receive;
    simulation.onerror = render.onerror = event => { fail(event.message); };
    // Rare focus boundaries wake the simulation even if its timer is throttled.
    // The authoritative state/edges remain in SAB; this is not a per-frame path.
    const focus = (focused: boolean) => {
        producer.focus(focused);
        simulation.postMessage({ type: 'input-wake' });
    };
    const cursor = (event: PointerEvent) => producer.cursor((event.clientX-left)/cssWidth, (event.clientY-top)/cssHeight);
    const keyboard = (event: KeyboardEvent) => {
        const code = GAME_KEYS.indexOf(event.code as typeof GAME_KEYS[number]);
        if (code < 0) return;
        const target = event.target;
        const uiOwned = target instanceof HTMLElement && (target.isContentEditable || ['INPUT','TEXTAREA','SELECT','BUTTON'].includes(target.tagName));
        // Releases always clear previous gameplay holds, even after focus moves to UI.
        if (event.type === 'keyup') { producer.edge(code, false); return; }
        if (uiOwned) { focus(false); return; }
        event.preventDefault(); producer.edge(code, true);
    };
    addEventListener('keydown', keyboard, eventOptions); addEventListener('keyup', keyboard, eventOptions);
    canvas.addEventListener('pointermove', cursor, eventOptions);
    canvas.addEventListener('pointerdown', event => {
        canvas.focus(); focus(true); cursor(event);
        if (event.button === 0 || event.button === 2) producer.edge(event.button === 0 ? 6 : 7, true);
    }, eventOptions);
    canvas.addEventListener('focus', () => focus(true), eventOptions);
    canvas.addEventListener('blur', () => focus(false), eventOptions);
    canvas.addEventListener('pointercancel', () => focus(false), eventOptions);
    addEventListener('pointerup', event => {
        if (event.button === 0 || event.button === 2) producer.edge(event.button === 0 ? 6 : 7, false);
    }, eventOptions);
    canvas.addEventListener('contextmenu', event => event.preventDefault(), eventOptions);
    addEventListener('blur', () => focus(false), eventOptions);
    addEventListener('focus', () => focus(!document.hidden && document.activeElement === canvas), eventOptions);
    document.addEventListener('visibilitychange', () => {
        if (captureActive && document.hidden) captureInvalid = 'Page hidden during capture';
        focus(!document.hidden && document.hasFocus() && document.activeElement === canvas);
    }, eventOptions);
    const resize = () => {
        const size = bounds();
        if (size.width === width && size.height === height) return;
        if (captureActive) captureInvalid = 'Canvas resized during capture';
        width = size.width; height = size.height;
        const message = { type: 'resize', width, height };
        simulation.postMessage(message); render.postMessage(message);
    };
    const observer = new ResizeObserver(resize); observer.observe(container);
    addEventListener('resize', resize, eventOptions);
    addEventListener('pagehide', stop, eventOptions);
    const editor = (data: unknown) => {
        if (stopped || !options.diagnostics || options.serverUrl !== 'https://127.0.0.1:9000') throw new Error('Local diagnostic session required');
        if (captureActive) captureInvalid = 'Editor operation during capture';
        simulation.postMessage(data);
    };
    const session: GameSession = { canvas, stop,
        inspect() { editor({ type: 'inspect-world' }); },
        applyWorldDiff(diff) { editor({ type: 'apply-world-diff', diff }); },
        capture(id) {
        if (stopped || !renderStarted) throw new Error('Game is not connected');
        if (captureActive) throw new Error('Capture already active');
        if (document.hidden) throw new Error('Capture requires a visible page');
        captureActive = true; captureInvalid = undefined;
        const message = { type: 'capture-begin', id };
        simulation.postMessage(message); render.postMessage(message);
    } };
    sessions.set(container, session);
    simulation.postMessage({ type: 'init', version: GAME_VERSION, diagnostics: !!options.diagnostics,
        serverUrl: options.serverUrl, userId: options.userId || `player-${crypto.randomUUID().slice(0,8)}`,
        certificateHash: options.certificateHash, allowVersionMismatch: !!options.allowVersionMismatch,
        width, height, input, buffers, floats: GAME_FLOATS, lifecyclePort: channel.port2 }, [channel.port2]);
    canvas.focus();
    return session;
}
