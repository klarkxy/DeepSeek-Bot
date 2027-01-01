import { MAP_SCHEME, createMapLoader } from "./map-source.js";
import { mapWorkerSource } from "./map-worker.generated.js";
import { vendorCss } from "./vendor-css.generated.js";

let workerUrl;
async function loadMapLibre() {
  const module = await import("maplibre-gl");
  const lib = "Map" in module ? module : module.default;
  if (lib.setWorkerUrl && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
    workerUrl ??= URL.createObjectURL(new Blob([mapWorkerSource], { type: "text/javascript" }));
    lib.setWorkerUrl(workerUrl);
  }
  lib.addProtocol?.(MAP_SCHEME, createMapLoader(lib.AJAXError));
  if (typeof document !== "undefined" && !document.getElementById("ds-bot-map-css")) {
    const style = document.createElement("style");
    style.id = "ds-bot-map-css";
    style.textContent = vendorCss;
    document.head.appendChild(style);
  }
  return lib;
}
export {
  loadMapLibre
};
