import template from "./probe-template.html?raw";
import "./probe.css";
import { mountWorkerProbe } from "./main";
const root = document.querySelector<HTMLElement>("#worker-probe")!;
root.innerHTML = template;
mountWorkerProbe(root);
