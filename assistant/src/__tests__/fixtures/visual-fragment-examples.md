<!-- Reference fragments that must keep passing validateVisualHtml.
     Extracted from the retired `visualize` bundled skill (PR 3, #1153 follow-up):
     the skill is gone but these hand-tuned examples are the validator's
     regression fixtures. Each fence below is one example; the info string
     (css/html/svg/...) is decorative. -->

```
ui_show { surface_type: "visual", data: { html: "<fragment>", height: 320 } }
```

```css
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
```

```css
background: var(--color-forest-100);
border-color: var(--color-forest-600);
color: var(--color-forest-900);
```

```html
<svg width="100%" viewBox="0 0 680 320" role="img">
  <title>One sentence.</title>
  <desc>What the boxes and arrows are.</desc>
  <style>
    text {
      font-family: var(--font-sans);
    }
    .th {
      font-size: 14px;
      font-weight: 500;
      fill: var(--content-strong);
    }
    .ts {
      font-size: 12px;
      fill: var(--content-secondary);
    }
    .box rect {
      fill: var(--surface-lift);
      stroke: var(--border-element);
    }
    .arr {
      stroke: var(--border-element);
      fill: none;
      marker-end: url(#a);
    }
  </style>
  <defs>
    <marker
      id="a"
      viewBox="0 0 10 10"
      refX="8"
      refY="5"
      markerWidth="6"
      markerHeight="6"
      orient="auto-start-reverse"
    >
      <path
        d="M2 1L8 5L2 9"
        fill="none"
        stroke="context-stroke"
        stroke-width="1.5"
        stroke-linecap="round"
      />
    </marker>
  </defs>
</svg>
```

```html
<g class="n-forest">
  <rect x="200" y="110" width="140" height="56" rx="8" />
  <text
    class="th"
    x="270"
    y="130"
    text-anchor="middle"
    dominant-baseline="central"
    >Resolver</text
  >
  <text
    class="ts"
    x="270"
    y="148"
    text-anchor="middle"
    dominant-baseline="central"
    >checks cache</text
  >
</g>
```

```css
.btn {
  padding: 6px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-element);
  background: transparent;
  font: 400 13px var(--font-sans);
  color: var(--content-default);
  cursor: pointer;
}
.btn:hover {
  background: var(--surface-hover);
}
```
