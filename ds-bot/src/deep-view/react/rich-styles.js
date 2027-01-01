export const richStyles = `
.dvui-root .dvui-flow { display: flex; flex-direction: column; gap: 8px; min-width: 0; container-type: inline-size; }
/* The step rail stays at reading size, including inside narrow card columns. */
.dvui-root .dvui-flow[data-steps] { position: relative; }
.dvui-root .dvui-flow[data-steps] > .dvui-flow-head { position: absolute; z-index: 1; inset-inline-end: 0; top: 10px; }
.dvui-root .dvui-flow[data-steps] .dvui-flow-steps { margin-inline-end: 32px; }
@media (hover: hover) { .dvui-root .dvui-flow:not(:hover):not(:focus-within) .dvui-flow-mode { opacity: 0; } }
.dvui-root .dvui-flow-steps { display: flex; flex-direction: column; min-width: 0; list-style: none; padding: 0; margin: 0; }
.dvui-root .dvui-flow .dvui-flow-steps > li,.dvui-root .dvui-flow .dvui-flow-steps > li + li { min-width: 0; position: relative; padding: 0; margin: 0; }
.dvui-root .dvui-flow-steps li:not(:last-child)::after { content: ""; position: absolute; left: 21px; top: 42px; bottom: -6px; width: 1px; background: var(--dsw-alias-border-l3); pointer-events: none; }
.dvui-root .dvui-flow-step { display: flex; align-items: flex-start; gap: 12px; width: 100%; padding: 9px 6px; background: transparent; border: 0; border-radius: var(--dvui-radius-ctl); text-align: start; font: inherit; color: inherit; }
.dvui-root button.dvui-flow-step { cursor: pointer; }
.dvui-root button.dvui-flow-step:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dvui-root .dvui-flow-number { display: grid; flex: none; place-items: center; width: 30px; height: 30px; border-radius: 50%; font-size: 13px; font-weight: 500; font-variant-numeric: tabular-nums; background: var(--dsw-alias-bg-layer-3); }
.dvui-root .dvui-flow-heading { display: flex; flex: 1; align-items: baseline; flex-wrap: wrap; gap: 2px 10px; min-width: 0; padding: 4px 0; overflow-wrap: anywhere; }
.dvui-root .dvui-flow-name { font-size: 15px; line-height: 22px; font-weight: 500; }
.dvui-root .dvui-flow-steps [data-emphasis] .dvui-flow-name { font-weight: 650; }
.dvui-root .dvui-flow-steps [data-tone=success] { --_status: var(--dvui-good-ink); }
.dvui-root .dvui-flow-steps [data-tone=warn] { --_status: var(--dvui-warn-ink); }
.dvui-root .dvui-flow-steps [data-tone=bad] { --_status: var(--dvui-bad-fg); }
.dvui-root .dvui-flow-steps [data-tone=accent] { --_status: var(--dvui-accent-fg); }
.dvui-root .dvui-flow-steps li[data-tone]:not([data-tone=neutral]) .dvui-flow-number { color: var(--_status); background: color-mix(in srgb, var(--_status) 10%, var(--dsw-alias-bg-layer-1)); }
.dvui-root .dvui-flow-steps li[data-selected][data-tone] .dvui-flow-number { color: var(--dsw-alias-bg-base); background: var(--dsw-alias-label-primary); }
.dvui-root .dvui-flow-chevron { flex: none; width: 7px; height: 7px; margin: 10px 8px 0 0; border: solid var(--dsw-alias-label-secondary); border-width: 0 1.5px 1.5px 0; transform: rotate(45deg); }
.dvui-root .dvui-flow-step[aria-expanded=true] .dvui-flow-chevron { transform: translateY(3px) rotate(225deg); }
.dvui-root .dvui-flow-note { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 3px 8px 9px 48px; font-size: 14px; line-height: 21px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; white-space: pre-wrap; }
.dvui-root .dvui-flow-note > span { min-width: 0; }
.dvui-root .dvui-flow-transition { font-size: 13px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-transition::before { content: "→"; margin-right: 8px; }
.dvui-root .dvui-flow-transition:not([data-tone=neutral]) { color: var(--_status); }
@container (min-width: 520px) {
  .dvui-root .dvui-flow-steps[data-compact] { flex-direction: row; }
  .dvui-root .dvui-flow-steps[data-compact] li { flex: 1; }
  .dvui-root .dvui-flow-steps[data-compact] .dvui-flow-step { flex-direction: column; align-items: center; text-align: center; gap: 5px; }
  .dvui-root .dvui-flow-steps[data-compact] .dvui-flow-heading { max-width: 100%; justify-content: center; }
  .dvui-root .dvui-flow-steps[data-compact] li:not(:last-child)::after { left: calc(50% + 23px); top: 24px; bottom: auto; width: calc(100% - 46px); height: 1px; }
  .dvui-root .dvui-flow-steps[data-compact] .dvui-flow-note { justify-content: center; padding-inline: 4px; }
}
.dvui-root .dvui-flow-head { display: flex; gap: 8px; align-items: center; min-width: 0; }
.dvui-root .dvui-flow-head .dvui-flow-expand { margin-inline-start: auto; }
.dvui-root .dvui-flow-canvas { min-width: 0; }
.dvui-root .dvui-flow-scroll { min-width: 0; overflow: auto; max-height: min(920px, 90vh); }
.dvui-root .dvui-flow-svg { display: block; margin-inline: auto; height: auto; user-select: none; }
.dvui-root .dvui-flow-svg [data-dim] { opacity: .45; }
.dvui-root .dvui-flow-node { cursor: pointer; color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-flow-node rect { fill: var(--dsw-alias-bg-layer-2); stroke: var(--dsw-alias-border-l4); stroke-width: 1; }
.dvui-root .dvui-flow-node text { font-family: inherit; font-weight: 600; font-size: 14px; fill: currentColor; }
.dvui-root .dvui-flow-node[data-tone=accent] { color: var(--dvui-accent-fg); }
.dvui-root .dvui-flow-node[data-tone=accent] rect { fill: var(--dvui-accent-bg); stroke: var(--dvui-accent-border); }
.dvui-root .dvui-flow-node[data-tone=success] { color: var(--dvui-good-ink); }
.dvui-root .dvui-flow-node[data-tone=success] rect { fill: var(--dvui-good-bg); stroke: var(--dvui-good-border); }
.dvui-root .dvui-flow-node[data-tone=warn] { color: var(--dvui-warn-ink); }
.dvui-root .dvui-flow-node[data-tone=warn] rect { fill: var(--dvui-warn-bg); stroke: var(--dvui-warn-border); }
.dvui-root .dvui-flow-node[data-tone=bad] { color: var(--dvui-bad-fg); }
.dvui-root .dvui-flow-node[data-tone=bad] rect { fill: var(--dvui-bad-bg); stroke: var(--dvui-bad-border); }
.dvui-root .dvui-flow-node:is(:hover,[data-emphasis],[aria-pressed=true]) rect { stroke: currentColor; stroke-width: 2; }
.dvui-root .dvui-flow-node[aria-pressed=true] text { text-decoration: underline; text-underline-offset: 3px; }
.dvui-root .dvui-flow-node:focus-visible rect { stroke: var(--dsw-alias-label-primary); stroke-width: 3; }
.dvui-root .dvui-flow-edge { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-edge[data-tone=accent] { color: var(--dvui-accent-fg); }
.dvui-root .dvui-flow-edge[data-tone=success] { color: var(--dvui-good-ink); }
.dvui-root .dvui-flow-edge[data-tone=warn] { color: var(--dvui-warn-ink); }
.dvui-root .dvui-flow-edge[data-tone=bad] { color: var(--dvui-bad-fg); }
.dvui-root .dvui-flow-group rect { fill: none; stroke: var(--dsw-alias-border-l3); stroke-dasharray: 5 4; }
.dvui-root .dvui-flow-group text,.dvui-root .dvui-flow-edge-label text { font-family: inherit; font-size: 12px; fill: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-edge-label rect { fill: var(--dsw-alias-bg-layer-1); }
.dvui-root.dvui-flow-dialog { display: flex; flex-direction: column; gap: 12px; min-height: 0; padding: 16px; color: var(--dsw-alias-label-primary); }
.dvui-root.dvui-flow-dialog .dvui-flow-head { flex: none; font-variant-numeric: tabular-nums; }
.dvui-root.dvui-flow-dialog .dvui-icon-action { width: 36px; height: 36px; font-size: 20px; }
.dvui-root.dvui-flow-dialog .dvui-flow-scroll { min-height: 120px; overscroll-behavior: contain; }
@keyframes dvui-flow-dash { to { stroke-dashoffset: -77; } }
@media (prefers-reduced-motion: no-preference) {
  .dvui-root .dvui-flow-link[data-motion] { animation: dvui-flow-dash 6s linear infinite; }
  .dvui-root .dvui-flow-link[data-motion=reverse] { animation-direction: reverse; }
}
.dvui-root .dvui-flow-selection { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-height: 22px; font-size: 14px; line-height: 20px; padding: 2px 2px 0; overflow-wrap: anywhere; }
.dvui-root .dvui-flow-selection > span:first-child { flex: 1 1 auto; min-width: 0; max-height: 25vh; overflow: auto; }
.dvui-root .dvui-flow-detail { display: flex; flex-direction: column; gap: 2px; padding: 8px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dvui-root .dvui-flow-detail-label { font-size: 13px; line-height: 20px; font-weight: 600; }
.dvui-root .dvui-flow-detail-text { color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-flow-detail[data-tone=accent] .dvui-flow-detail-label { color: var(--dsw-alias-state-business-primary); }
.dvui-root .dvui-flow-detail[data-tone=success] .dvui-flow-detail-label { color: var(--dsw-alias-state-success-primary); }
.dvui-root .dvui-flow-detail[data-tone=warn] .dvui-flow-detail-label { color: var(--dsw-alias-state-warn-primary); }
.dvui-root .dvui-flow-detail[data-tone=bad] .dvui-flow-detail-label { color: var(--dsw-alias-state-error-primary); }
.dvui-root .dvui-map { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dvui-root .dvui-map-frame { position: relative; height: 280px; min-height: 180px; overflow: hidden; border: .5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-map .dvui-map-host { position: absolute; inset: 0; }
.dvui-root .dvui-map .maplibregl-map { font-family: inherit; }
.dvui-root .dvui-map .maplibregl-cooperative-gesture-screen { display: none; }
.dvui-root .dvui-map .maplibregl-ctrl-group { background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-stroke); }
.dvui-root .dvui-map .maplibregl-ctrl-group button { color: var(--dsw-alias-label-primary); }
.dvui-root .dvui-map .maplibregl-ctrl-group button + button { border-top-color: var(--dsw-alias-border-l2); }
.dvui-root[data-dvui-scheme=dark] .dvui-map .maplibregl-ctrl-group button .maplibregl-ctrl-icon { filter: invert(1); }
.dvui-root .dvui-map-pin { display: block; width: 16px; height: 16px; padding: 0; border: 2px solid var(--dsw-alias-bg-base); border-radius: 50%; background: var(--dvui-accent-fg); box-shadow:var(--dsw-elevation-soft); cursor: pointer; }
.dvui-root .dvui-map-pin[aria-pressed=true] { background: var(--dvui-good-fg);  transform: scale(1.18); }
.dvui-root .dvui-map-pin:focus-visible,.dvui-root .dvui-map-location:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dvui-root .dvui-map-pin { min-height: 0; }
@media (pointer: coarse) { .dvui-root .dvui-map-pin::after { content: ""; position: absolute; inset: -16px; } }
.dvui-root .dvui-map-notice { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 16px; text-align: center; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-secondary); pointer-events: none; }
.dvui-root .dvui-map-notice small { color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map-attribution { display: flex; flex-wrap: wrap; gap: 0 8px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dvui-root .dvui-map-attribution a { color: inherit; }
.dvui-root .dvui-map-detail { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); font-size: 13px; line-height: 20px; }
.dvui-root .dvui-map-detail > [role=status] { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dvui-root .dvui-map-detail > [role=status] > span:first-child { font-weight: 600; }
.dvui-root .dvui-map-detail > [role=status] > span + span { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dvui-root .dvui-map-locations { display: flex; flex-wrap: wrap; gap: 6px; }
.dvui-root .dvui-map-location { padding: 4px 11px; font: inherit; font-size: 12px; line-height: 20px; cursor: pointer; color: var(--dsw-alias-label-primary); border: .5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-base); }
.dvui-root .dvui-map-location[aria-pressed=true] { border-color: var(--dvui-accent-border); background: var(--dvui-accent-bg); }
.dvui-root .dvui-map-location:hover { background: var(--dsw-alias-interactive-bg-hover); }

.dvui-root .dvui-map-frame[data-unavailable] { height: auto; min-height: 0; }
.dvui-root .dvui-map-frame[data-unavailable] .dvui-map-host { visibility: hidden; }
.dvui-root .dvui-map-frame[data-unavailable] .dvui-map-notice { position: relative; padding: 10px; }

`
