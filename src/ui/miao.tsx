import { memo } from "preact/compat";

export const MIAO_ICON = "miao-obsidian-cat";
const head = "M2 159C8 128 38 49 54 23Q65 4 84 17L153 69Q163 77 174 68L242 7Q267 -13 279 18C290 50 319 125 324 156C337 226 285 287 205 292Q164 295 121 292C43 287 -10 231 2 159Z";
const star = "M309 -70Q316 -40 346 -33Q316 -26 309 4Q302 -26 272 -33Q302 -40 309 -70Z";
const eyes = "M137 129v49M238 115v52";

// Obsidian custom icons use a 100 × 100 coordinate system. Cut out the eyes
// so the ribbon background shows through on hover and in custom themes.
export const ribbonCat = `<g transform="translate(6 21) scale(.25)" stroke="none" fill="currentColor"><path fill-rule="evenodd" d="${head} M122 129a15 15 0 0 1 30 0v49a15 15 0 0 1 -30 0Z M223 115a15 15 0 0 1 30 0v52a15 15 0 0 1 -30 0Z"/><path fill="#00a497" d="${star}"/></g>`;

export const Miao = memo(function Miao({ state, size = 20, unread }: {
  state: import("../core/companion").CatState; size?: number; unread?: boolean;
}) {
  return <svg class="miao-cat" data-state={state} data-unread={unread ? "" : undefined} aria-hidden="true" width={size} height={size} viewBox="-22 -86 392 396">
    <g class="miao-cat-head">
      <path d={head} fill="currentColor" />
      <path class="miao-cat-eyes" d={eyes} fill="none" stroke="var(--miao-panel, var(--background-primary, white))" stroke-width={size > 32 ? 21 : 30} stroke-linecap="round" />
    </g>
    {state === "attention" && <path class="miao-cat-bang" d="M318 -65v54m0 48v2" fill="none" stroke="var(--color-orange, #d97706)" stroke-width="30" stroke-linecap="round" />}
    <path class="miao-cat-star" d={star} fill="#00a497" />
  </svg>;
});
