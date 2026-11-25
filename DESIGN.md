# Orby Design System — Deep Space Instrument

Implementation contract for the Orby workbench UI. Every color, size, spacing step, radius,
and duration used in `static/style.css`, `static/python_ide.css`, and `templates/*.html`
traces back to a token in this file. If a value is not here, it does not belong in the CSS.

## 0. Research Log

- **Embedded refs:** shortlisted `linear.app` (dark-native engineer tool, purple accent,
  luminance-stacked surfaces), `warp` (block-based command output anatomy), `supabase`
  (database-console domain fit, but emerald accent fights the brand). Picked
  `redesign-skill` (Layer A) + `linear.app` (Layer B) — Linear's single-violet discipline and
  "darkness as the medium" doctrine fix exactly the two loudest defects found in the audit
  (the cyan→indigo→violet gradient and flat `#101016` panels), and its precision/density suits
  a query workbench. `warp`'s command-block anatomy informed Section 5.6 as a structural
  influence only; no warp tokens were imported.
- **Audit of the existing UI:** performed against the running app via `getComputedStyle`, not
  from reading the source. Findings are recorded in Accepted Debt and drove every decision below.
- **Runtime truth:** the previous stylesheet declared `font: 12px/1.5 Inter` but **no font was
  ever loaded** — no `@font-face`, no `<link>`, no webfont request. The declared typeface was
  fictional and every glyph rendered in `system-ui`. Fonts are now self-hosted (§3).
- **Lazyweb:** skipped — no external design reference was requested and the Layer B pick
  supplies the visual language. Not needed for a token-contract extraction.
- **Imagen drafts:** skipped — same reason. The signature moment (§1) is specified as a
  CSS/SVG construction that must be built, not generated.
- **Layer A `layout-skill.md`** loaded as the app-shell operating reference; it owns scroll
  ownership and the two CSS contracts, and contributes no visual direction.

## 1. Atmosphere & Identity

A precision instrument on a night-side console. Orby should feel like calibrated equipment
rather than a website: cool, quiet, and exact. The canvas is a blue-black that never reads as
flat neutral gray — every neutral in the system carries a faint blue-violet cast, so the whole
interface reads as one continuous material instead of a stack of unrelated boxes. Darkness is
the medium, not the absence of design: hierarchy is built from **luminance steps** and hairline
translucent borders, because drop shadows are nearly invisible on dark surfaces and were being
misused as decoration. Dense where data demands it, spacious where it doesn't.

**The signature is the orbital instrument.** Orby's mark is a body in orbit, and the interface
carries that literally: concentric elliptical rings built with real light — gradient stroke
falloff, layered depth blurs, a lit core — rotating once per minute behind the empty console
state, and ghosted at very low opacity behind the connection rail. It is the one place the
product is allowed to be atmospheric. Everywhere else earns its light from information. A fine
film grain overlays the entire canvas so no region reads as untextured vector.

## 2. Color

### 2.1 Surface ramp — luminance stacking

Five steps, each a measurable luminance increase over the one below. This is the primary depth
mechanism; borders and shadows only support it.

| Role | Token | Value | Relative luminance | Usage |
|------|-------|-------|--------------------|-------|
| Canvas | `--surface-canvas` | `#070810` | ~3.5% | App background, empty regions |
| Panel | `--surface-panel` | `#0b0c15` | ~5.5% | Rail, console, sidebar regions |
| Raised | `--surface-raised` | `#111320` | ~8% | Cards, command blocks, inputs |
| Overlay | `--surface-overlay` | `#181a29` | ~11% | Popovers, menus, cell popups |
| Hover | `--surface-hover` | `#1e2133` | ~14% | Hover fill on raised surfaces |

### 2.2 Text ramp

Four tiers, mirroring the surface ramp's discipline. Contrast ratios are verified against the
surface each tier actually sits on (§8).

| Role | Token | Value | Usage |
|------|-------|-------|-------|
| Primary | `--text-primary` | `#eef0f7` | Queries, values, headings |
| Secondary | `--text-secondary` | `#c3c8d9` | Body, descriptions, labels |
| Tertiary | `--text-tertiary` | `#8b91a6` | Metadata, placeholders, hints |
| Quaternary | `--text-quaternary` | `#646a80` | Timestamps, disabled, axis labels |

### 2.3 Accent — one chromatic voice

A single violet carries every interactive and active state. It is **never** decorative.

| Role | Token | Value | Usage |
|------|-------|-------|-------|
| Accent | `--accent` | `#7170ff` | Focus rings, active states, primary CTA |
| Accent hover | `--accent-hover` | `#8b8aff` | Hover on accent-filled surfaces |
| Accent pressed | `--accent-strong` | `#5b53e0` | Pressed / selected |
| Accent wash | `--accent-wash` | `rgba(113,112,255,.12)` | Selected row tint, subtle active bg |
| Accent edge | `--accent-edge` | `rgba(113,112,255,.38)` | Focus ring hairline |
| Ink on accent | `--accent-ink` | `#0a0a12` | Text on a filled accent surface |

**Cyan is demoted.** Orby's brand cyan survives as a *data* color for JSON keys and live
"connected" signals. It is not used for chrome, buttons, borders, or gradients. The previous
`--grad-accent: linear-gradient(135deg, #67e8f9, #6366f1, #8b5cf6)` is **deleted** — a
three-hue gradient on a single CTA was the loudest slop signal in the previous build.

### 2.4 Data & syntax

Used inside output surfaces only. Desaturated to sit inside the palette rather than on top of it.

| Role | Token | Value |
|------|-------|-------|
| Key | `--data-key` | `#63d9e8` |
| String | `--data-string` | `#7ee0a8` |
| Number | `--data-number` | `#f0b866` |
| Boolean | `--data-bool` | `#a99bf5` |
| Null | `--data-null` | `#6b7085` |

### 2.5 Status

| Role | Token | Value | Usage |
|------|-------|-------|-------|
| Success | `--status-ok` | `#3ecf8e` | Connected, query succeeded |
| Pending | `--status-pending` | `#f0b429` | Connecting, in-flight |
| Danger | `--status-danger` | `#f2555a` | Disconnected, error, **stage (read/write)** |
| Read-only | `--status-readonly` | `#f0b429` | `[READ ONLY]` badge |

`--status-danger` doubles as the stage-environment signal: Orby's "Stage (read/write)" profile
is the one mode that can mutate data, so it wears the alarm color, not an informational one.

### 2.6 Lines

Translucent white, never solid dark-on-dark.

| Role | Token | Value |
|------|-------|-------|
| Subtle | `--line-subtle` | `rgba(255,255,255,.06)` |
| Default | `--line` | `rgba(255,255,255,.09)` |
| Strong | `--line-strong` | `rgba(255,255,255,.14)` |
| Highlight | `--line-highlight` | `rgba(255,255,255,.07)` — top rim light on raised surfaces |

### 2.7 Rules

- Depth comes from the §2.1 ramp. A border or shadow never substitutes for a luminance step.
- Accent is reserved for interactive and active state. If it is not clickable, focusable,
  selected, or running, it does not get the accent.
- No gradient spans more than one hue family. The signature orbital ring (§1) is the sole
  multi-hue gradient in the system, and it appears exactly once per screen.
- Every gray in the system is tinted blue-violet. Introducing a warm gray breaks the material.
- No new color may be introduced without adding a row to this table first.

## 3. Typography

### 3.1 Stack

- **Sans:** `Geist Variable`, self-hosted at `/static/fonts/geist-latin-var.woff2` (weight
  axis 300–700), falling back to `ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif`.
- **Mono:** `Geist Mono Variable`, self-hosted at `/static/fonts/geist-mono-latin-var.woff2`
  (weight axis 400–600), falling back to `ui-monospace, "SF Mono", Menlo, monospace`.

Both are OFL-licensed and served from the app's own origin — Orby is deployed inside private
networks and must not depend on a font CDN to render correctly. `font-display: swap`.

Applied globally: `font-feature-settings: "cv01", "ss03"` (single-story `a`, geometric
alternates — without these Geist reads as a generic grotesque) and
`font-variant-numeric: tabular-nums` so columns of counts, durations, ports, and byte sizes
align vertically.

### 3.2 Scale

Six steps. Sizes are absolute because this is a fixed-chrome application shell, not a fluid
document.

| Token | Size | Weight | Line height | Tracking | Usage |
|-------|------|--------|-------------|----------|-------|
| `--text-display` | 20px | 560 | 1.2 | -.02em | Empty-state headline, brand lockup |
| `--text-title` | 15px | 560 | 1.3 | -.012em | Panel titles, section headers |
| `--text-body` | 13px | 430 | 1.5 | -.006em | Default text, all inputs |
| `--text-meta` | 12px | 450 | 1.45 | 0 | Metadata, helper text, tool badges |
| `--text-label` | 11px | 520 | 1.35 | .01em | Field labels |
| `--text-micro` | 10px | 580 | 1.3 | .07em | Uppercase overlines, status badges |

### 3.3 Rules

- **13px is the floor for anything a user reads as content.** Inputs, queries, values, and
  menu items are `--text-body`. The previous build set inputs to 10px at weight 700, which is
  the single worst legibility defect found in the audit.
- 10px is permitted **only** for uppercase non-essential overlines and compact status badges,
  where it functions as a label rather than as reading text. Recorded in §8.
- Weights are limited to **400 / 430 / 450 / 520 / 560 / 580**. Nothing at 700 or 800 — the
  previous run button at weight 800 was shouting on a surface that should whisper.
- Negative tracking scales with size: `-.02em` at 20px down to `0` at 12px. Positive tracking
  is reserved for uppercase micro labels.
- Mono is for anything the user must scan column-wise or copy exactly: queries, hosts, ports,
  key names, JSON, table cells, durations, byte counts.
- Long unbroken strings (hosts, key names, JWTs) use `overflow-wrap: anywhere` and
  `min-inline-size: 0` so they never force horizontal scroll.

## 4. Spacing & Layout

### 4.1 Base unit

4px. All spacing is a token; no ad-hoc values.

| Token | Value | Usage |
|-------|-------|-------|
| `--space-1` | 4px | Icon-to-label, badge inset |
| `--space-2` | 8px | Inline groups, list gaps, chip padding |
| `--space-3` | 12px | Default field padding, block rhythm |
| `--space-4` | 16px | Panel padding, section separation |
| `--space-5` | 20px | Comfortable section inner spacing |
| `--space-6` | 24px | Panel inner padding, empty-state padding |
| `--space-8` | 32px | Between major groups |
| `--space-10` | 40px | Large vertical separation |

### 4.2 Chrome dimensions

These values are **regression-guarded**: `main_test.go` asserts the literal declarations
`--left-sidebar-width: 280px;`, `--right-sidebar-width: 340px;`, `top: 48px;`,
`inset: 48px 0 0;`, `grid-template-rows: 36px 38px minmax(0, 1fr);`, and
`.rail-toolbar .icon-button { width: 100%; height: 30px; }`. They encode fixes for real
layout bugs (page-level horizontal overflow, clipped connection profiles, a footer pushed
off-screen) and must not be changed without updating those tests deliberately.

| Token | Value | Usage |
|-------|-------|-------|
| `--topbar-h` | 48px | Fixed application header |
| `--rail-w` / `--left-sidebar-width` | 280px | Connection rail width (user-resizable 200–420px) |
| `--sidebar-w` / `--right-sidebar-width` | 340px | Settings sidebar width (user-resizable 260–520px) |
| `--rail-header-h` | 36px | Rail "Connections" heading row |
| `--rail-toolbar-h` | 38px | Rail action-button row |
| `--run-btn-min` | 84px | Reserved Run-button track in every composer grid |
| `--control-h` | 30px | Standard input, select, compact button height |
| `--control-h-lg` | 34px | Primary action (Run) height |
| `--tap-min` | 28px | Minimum interactive hit area |

The rail is a three-row grid — `36px 38px minmax(0, 1fr)` — so the connection list is the only
scroll owner in that column and profile groups can never shrink or clip.

### 4.3 Layout primitives

The shell is a **`scroll-body-shell`**: a fixed header row over a three-region body.

- **Fixed:** topbar, both sidebars, the composer.
- **Scrolls:** `.output-scroll` owns vertical scroll for the console region and nothing else.
  Both sidebars own their own scroll (`.connection-list`, `.history-list`). Nested scrollbars
  are permitted here only because each has a named job.
- **Bounded height:** every scroll container has a `min-block-size: 0` ancestor chain and the
  shell is bounded by `100dvb`, never `100vh` — `vh` triggers the iOS Safari address-bar jump.
- **Overflow-safe tracks:** any repeated-column grid uses
  `repeat(auto-fit, minmax(min(<min>, 100%), 1fr))` so tracks collapse instead of forcing
  horizontal scroll on narrow viewports.

### 4.3a Enforced layout invariants

`main_test.go` asserts these exact declarations. They are the compatibility surface between
this design system and the existing `app.js` composer logic — the reserved `38px` / `34px`
tracks align with the icon toggles and the Run button, and the fluid track carries the
plugin-generated inputs. Restyle around them, never through them.

| Invariant | Why it exists |
|-----------|----------------|
| `#output-area { display: grid; gap: 8px; min-width: 0; }` | One compact gap between result cards; `min-width: 0` stops a wide payload from forcing page-level horizontal scroll. |
| `.cmd-block {\n  min-width: 0;` / `.cmd-output { min-width: 0;` | Result containment — a long unbroken value must clip inside its card, not widen the page. |
| `.terminal-pane { min-width: 0; }` and never `min-width: 600px` | The console column must be allowed to shrink on narrow viewports. |
| `.operator-composer .composer-input, .composer-select { flex: 1 1 0; }` | Inputs share width equally; `0` basis prevents long content from winning the flex contest. |
| `padding: 0 28px 0 9px;` on composer controls | Reserves room for the custom-select chevron without a separate per-input `padding-right` (which the tests forbid, because it makes editable controls different widths). |
| `.operator-composer.has-leading { grid-template-columns: 38px 34px minmax(…, 1fr) 38px minmax(var(--run-btn-min), auto); }` at three breakpoints | Composer grid stays aligned whether or not a plugin injects a leading control. |
| `.plugin-action-panel {\n  position: static;` | The filter panel reserves space in the stack; overlaying output was a bug. |
| `.connection-list { min-height: 0; overflow-y: auto; display: grid; grid-auto-rows: max-content;` | One outer scrollbar; profile groups keep their natural height instead of being clipped. |
| `html.left-panel-collapsed .operator-main` / `html.right-panel-collapsed .operator-main` | Pre-paint collapse bootstrap from `localStorage` must apply before first paint, or the shell flashes at full width. |

### 4.4 Breakpoints

Layout states, named for what they do.

| Name | Width | Behavior |
|------|-------|----------|
| `--bp-wide` | > 1200px | Full three-region layout |
| `--bp-medium` | ≤ 1200px | Composer track compacts to `minmax(260px, 1fr)` |
| `--bp-narrow` | ≤ 1050px | Composer gains `overflow-x: auto`; track `minmax(300px, 1fr)` |
| `--bp-tight` | ≤ 820px | Composer track collapses to `minmax(0, 1fr)` |
| `--bp-compact` | ≤ 680px | Sidebars become overlay drawers (`mobile-left-open` / `mobile-right-open`); rail and settings collapse by default |

At 375px the shell must present one readable column with no horizontal scrollbar on primary
content.

## 5. Components

Primitives are listed in the order they appear in the DOM. Each names its states so the CSS
has an explicit target for every one.

### 5.1 Panel
- **Structure:** `<aside class="connection-rail">`, `<section class="terminal-pane">`, `<aside class="connection-sidebar">`
- **Variants:** `panel--canvas`, `panel--raised`
- **Spacing:** `--space-4` inner, `--space-2` between stacked groups
- **States:** default, collapsed (`left-panel-collapsed` / `right-panel-collapsed`), mobile overlay (`mobile-left-open` / `mobile-right-open`), resizing (`is-resizing-sidebar`)
- **Accessibility:** `<aside>` with `aria-label`; collapse toggles carry `aria-expanded` and `aria-controls`
- **Layout:** `sidebar` primitive; the console panel is the `scroll-body-shell` body

### 5.2 Section header
- **Structure:** `<h2>` + optional trailing meta chip
- **Typography:** `--text-label`, uppercase, `--text-micro`, `--text-quaternary`
- **Spacing:** `--space-4` block, `--space-2` inline
- **States:** default, with-trailing-meta
- **Accessibility:** real heading element, preserves document outline

### 5.3 Field
- **Structure:** `<label>` wrapping a caption and one control
- **Variants:** text input, `select`, `custom-select`, `search`, `textarea`
- **Typography:** caption `--text-label`; control value `--text-body` at weight 430 (**not** bold)
- **Spacing:** `--space-2` between caption and control; `--space-1`/`--space-2` control padding
- **States:** default, hover, focus (`--accent-edge` ring + `--accent-wash` fill), `field-error`, `expanded`, `has-leading`, disabled
- **Accessibility:** visible focus ring; `aria-required` on required fields; error text is real text, never a color-only signal
- **Motion:** `--dur-fast` on border-color and background-color

### 5.4 Button
- **Structure:** `<button>`, optionally an SVG glyph span
- **Variants:** `primary` (Run), `ghost`, `subtle`, `icon`, `danger`
- **Typography:** `--text-body` at weight 520; icon-only buttons carry `aria-label` + `title`
- **Spacing:** `--space-3` inline for primary, `--space-2` for ghost/subtle
- **States:** default, hover, active (`scale(.98)`), focus-visible, `is-running` (morphs to Stop), `is-confirmed` (brief success flash), disabled
- **Accessibility:** `aria-expanded` on disclosure buttons; focus ring never removed without an equal replacement
- **Motion:** `--dur-fast` transform + background-color

### 5.5 Connection item
- **Structure:** `.connection-item` > `.connection-item-copy` (strong + small) + `.connection-dot` + `.connection-env-badge`
- **Variants:** grouped (`.connection-group` > `.connection-group-summary` + `.connection-group-items`) and flat
- **Spacing:** `--space-2` inset, `--space-3` between items
- **States:** default, hover, `is-active` (selected → `--accent-wash` + accent left rule), connected, `is-stage`
- **Accessibility:** selection is conveyed by background *and* a left accent rule, never color alone; names truncate with `text-overflow: ellipsis`
- **Layout:** `stack` inside a scrolling `cluster`

### 5.6 Command block
- **Structure:** `<article class="cmd-block">` > `.cmd-header` (`.cmd-time`, `.tool-badge`, `.cmd-query`, `.cmd-meta`) + `.cmd-output` > `.virtual-output` > `.virtual-scroll`
- **Variants:** `cmd-block-error`, format variants (`data-output-format`)
- **Typography:** query and payload in mono `--text-body`; metadata `--text-meta`; counts and durations in mono with tabular numerals
- **Spacing:** `--space-3` header padding, `--space-2` between meta chips
- **States:** default, `is-error` (`--status-danger` left rule), `is-latest` (accent hairline), expanded (`is-expanded` / `aria-expanded`), running (`is-running` shimmer on the status dot)
- **Accessibility:** the block is an `<article>`; action buttons carry `aria-label`; output region is `role="region"` with `tabindex="0"` and an `aria-label`
- **Layout:** `stack`; `.virtual-scroll` owns output scroll
- **Motion:** `--dur-base` on expand/collapse via `grid-template-rows` transition avoided in favor of transform/opacity on the inner scroller

### 5.7 Status dot
- **Structure:** `<span class="status-dot">`, or `.connection-dot` in the rail
- **States:** disconnected, pending, connected, stage — driven by the parent `data-state` attribute
- **Accessibility:** never the sole carrier of state; always paired with a text label
- **Motion:** `is-running` pulses opacity only (`--dur-slow`, infinite), and only while a query is actually in flight

### 5.8 Badge
- **Structure:** `.tool-badge`, `.hist-badge`, `.connection-env-badge`, `.cmd-env`, `.cmd-count`, `.cmd-format`, `.cmd-status`
- **Typography:** `--text-micro`, uppercase, weight 580
- **Spacing:** `--space-1`/`--space-2` inset
- **Radius:** `--radius-xs`
- **States:** neutral, tool-specific (Aerospike / Redis hue shift), stage (danger), error
- **Accessibility:** text content, not icon-only

### 5.9 Custom select
- **Structure:** button (`.custom-select-trigger` + `.custom-select-value` + `.custom-select-icon`) over a hidden native `<select>`, plus `.custom-select-menu` list
- **States:** default, hover, focus, `is-open` / `expanded`, `custom-select-native` (progressive-enhancement escape hatch), disabled
- **Accessibility:** the native `<select>` remains in the DOM and stays focusable so keyboard and screen-reader behavior is native; the visual trigger mirrors its value
- **Motion:** `--dur-fast` opacity + `translateY(-2px)` on the menu; no layout animation

### 5.10 Data cell & cell popup
- **Structure:** `.cell-popup` > `.cell-popup-header` (+ `.cell-popup-badge`, `.cell-popup-toggle`) + `.cell-popup-body` (`.cell-popup-col`, `.cell-popup-pre`) + `.cell-popup-actions` (`.cell-popup-copy`, `.cell-popup-close`)
- **Typography:** values in mono `--text-body`, tabular numerals
- **Radius:** `--radius-md`; overlay elevation per §7
- **States:** default, expanded, copy-confirmed
- **Accessibility:** `role="dialog"` with `aria-label`, focus moves into the popup, `Escape` closes and returns focus to the cell

### 5.11 Tree row
- **Structure:** `.browse-tree` / `.expression-tree` rows: `.browse-group-head`, `.browse-key`, `.browse-cluster`, `.expression-head`
- **Typography:** key names mono `--text-body`; counts `--text-meta`
- **Spacing:** `--space-1` row inset, indent per depth level via `--space-3`
- **States:** default, hover, `is-drag-over` (drop target → accent edge), `is-dragging` (source → reduced opacity)
- **Layout:** `stack`, depth expressed with logical `padding-inline-start` so it mirrors under RTL

### 5.12 Empty state — the signature
- **Structure:** `#empty-state` containing the orbital ring (`.orbital`, three `.orbital-ring` layers, `.orbital-core`) plus copy and a meta line
- **Visual:** concentric ellipses with gradient stroke falloff and layered blur depth, a lit core, rotating once per minute; film grain overlays the canvas
- **Typography:** headline `--text-display`, body `--text-body`, meta `--text-meta`
- **Spacing:** `--space-6` padding
- **States:** default; the ring animation halts under `prefers-reduced-motion`
- **Accessibility:** `aria-hidden` on the decorative ring; the copy carries all meaning

### 5.13 Resize handle
- **Structure:** `.sidebar-resizer` with `role="separator"`, `aria-orientation="vertical"`, `tabindex="0"`
- **States:** default (1px hairline), hover (accent edge), `is-dragging`, `is-drag-over`
- **Accessibility:** keyboard-operable via arrow keys; `aria-valuenow` maintained on the separator
- **Motion:** background-color only, `--dur-fast`

### 5.14 Key-type chip
- **Structure:** `.kbt-type`, `.kbt-ttl`, plus dynamic `.kbt-<type>` variants emitted by the plugin metadata
- **Typography:** `--text-micro` mono uppercase
- **Radius:** `--radius-xs`
- **States:** per Redis type and Aerospike bin type; TTL chips carry a distinct hue

## 6. Motion & Interaction

### 6.1 Timing

| Token | Duration | Easing | Usage |
|-------|----------|--------|-------|
| `--dur-fast` | 110ms | `--ease-out` | Hover, press, focus ring, chip tint |
| `--dur-base` | 180ms | `--ease-out` | State change, select menu, disclosure |
| `--dur-slow` | 280ms | `--ease-spring` | Panel/overlay entrance |
| `--dur-orbit` | 60s | `linear` | Signature ring rotation, infinite |

Easings: `--ease-out: cubic-bezier(.2,.8,.3,1)`, `--ease-spring: cubic-bezier(.16,1,.3,1)`.

### 6.2 Rules

- **Only `transform` and `opacity` are animated.** No `width`, `height`, `top`, `left`, `margin`,
  or `padding` transitions. Disclosure uses grid-template-row interpolation only where a
  transform cannot express it, and never on a scroll container.
- Every interactive element carries hover, active, and focus-visible. A hover that changes
  nothing is a defect.
- **Motion serves meaning.** The orbital ring is the single signature moment. Everything else
  animates only to signal an interaction or a state change. No decorative loops, no entrance
  cascades on data rows.
- The `is-running` pulse runs only while a query is in flight, and stops on completion.
- `prefers-reduced-motion: reduce` sets `--dur-*` to `1ms`, halts the orbital rotation, and
  removes all non-essential transitions.

## 7. Depth & Surface

**Strategy: mixed — luminance stacking primary, hairline borders as structure, shadow reserved
for true overlays.** Depth is communicated by the §2.1 ramp. Borders give wireframe structure.
Shadows appear only where an element genuinely floats above the page.

| Level | Treatment | Usage |
|-------|-----------|-------|
| `--shadow-flat` | none | Canvas, panels |
| `--shadow-raise` | `0 1px 2px rgba(4,5,12,.5)` | Command blocks, raised cards at rest |
| `--shadow-lift` | `0 8px 24px -6px rgba(4,5,12,.65)` | Popovers, custom-select menus, cell popups |
| `--shadow-modal` | `0 24px 60px -12px rgba(4,5,12,.8)` | Overlays only |
| `--ring-focus` | `0 0 0 3px var(--accent-wash), 0 0 0 1px var(--accent-edge)` | Focus-visible on every control |

Shadows are tinted to the canvas hue (`#04050c`), never pure black — pure-black shadow on a
blue-black surface reads as a gray smudge. `--line-highlight` adds a 1px top rim to raised
surfaces so they catch light from above.

The previous build's `rgba(99,102,241,.6) 0 6px 20px -6px` glow on the Run button is deleted:
a saturated glow on a dark surface is decoration, not elevation.

## 8. Accessibility Constraints & Accepted Debt

### 8.1 Constraints

- **Target: WCAG 2.2 AA.** Body and input text ≥ 4.5:1 against its actual surface; large text
  (≥ 18.66px bold or ≥ 24px) and UI component boundaries ≥ 3:1.
- Every interactive element has a visible focus-visible indicator. Focus outlines are never
  removed without a replacement of equal visibility.
- Full keyboard reachability: the composer submits on Enter, the custom select keeps a real
  native `<select>` focusable, the sidebar separators are arrow-key operable, cell popups trap
  and restore focus, `Escape` closes every overlay.
- `prefers-reduced-motion: reduce` is honored (§6.2).
- Status is never conveyed by color alone — every dot has a text label, every selected row has
  a left accent rule in addition to its tint.
- All form errors are rendered as text and bound to their control, not as a red border alone.

### 8.2 Accepted debt

| Item | Location | Why accepted | Exit |
|------|----------|--------------|------|
| 10px uppercase overlines | `.rail-header h2`, `.sidebar-section h2`, badges | Per §3.3 these are non-essential labels, not reading text. The 14px body floor is impractical for a dense operator console where panel headers compete with 13px data for vertical space. | Raise to `--text-label` (11px) if user testing shows operators straining to read region headers. |
| 12px cap on `--text-meta` for timestamps and durations | `.cmd-meta` | Secondary metadata adjacent to 13px content. Kept distinguishable by weight and color, not size alone. | — |
| Dark theme only; no light theme | Whole app | Orby is an internal operator tool, typically on a darkened display. A second theme would halve the craft available per theme. | Add a `[data-theme="light"]` token override block; the token architecture already supports it without touching component CSS. |
| Brand cyan retained as a data color | JSON keys, connected signals | Removing it entirely would break Orby's brand continuity and the key/string distinction operators rely on. Demoted from chrome to data so it no longer reads as decoration. | — |
| Composer is a single 48px row at desktop | `#query-form` | Preserved from the existing DOM contract; the plugin metadata system injects variable-width controls. Height and internal rhythm are retuned, but the single-row structure is unchanged to avoid touching `app.js`. | Multi-row composer if the plugin API ever supports it. |
| `static/python_ide.css` is a separate file | Python IDE panel | Kept as its own file to match the existing asset split; it consumes the same tokens and adds no new ones. | Merge into `style.css` if a third panel island appears. |

### 8.3 Removed defects

Recorded because they were found in the audit and are fixed by this system:

| Defect | Previous value | Now |
|--------|-----------------|-----|
| Inputs at 10px / weight 700 | `#connection-name` computed `10px` `700` | `--text-body` 13px / 430 |
| Base font 12px with no font loaded | `font: 12px/1.5 Inter` (Inter never fetched) | Geist Variable, self-hosted, 13px base |
| Cyan→indigo→violet CTA gradient | `--grad-accent` 135° 3-stop | solid `--accent` violet fill |
| Radius tokens declared then ignored | declared `8/10/14`; used `5`, `6`, `18` | one 4-step radius scale, obeyed |
| Inverted heading hierarchy | rail `h2` 9px vs sidebar `h2` 11px | both `--text-label` 11px/520, differentiated by color not size |
| Saturated glow on primary action | `rgba(99,102,241,.6)` blur | `--shadow-raise`, hue-tinted |
| Ad-hoc spacing (3px gaps, 7px padding) | `gap: 3px`, `padding: 7px 8px` | 4px scale, `--space-2` / `--space-3` |
