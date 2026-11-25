# Orbital Command Field — Single Sign-in Card QA

- Source visual truth: `/home/drblue/Lab/Orby/static/brand/orbital-command-field-clean.webp`
- Normalized source: `/tmp/orby-single-box-source-1440.png`
- Implementation screenshot: `/tmp/orby-single-box-pass.png`
- Combined comparison: `/tmp/orby-single-box-comparison.png`
- Viewport: 1440 × 900 CSS pixels, desktop, device scale factor 1
- Source and implementation pixels: source 1586 × 992 normalized to 1440 × 900; implementation 1440 × 900
- State: unauthenticated Python workspace sign-in, username focused

## Findings

- No actionable P0, P1, or P2 differences remain.
- Exactly one sign-in card is visible: the live, functional HTML form.

## Full-view comparison evidence

The clean source and implementation share the same planet, Orby mark, rings, satellite, data trails, code fragments, crop, and image quality. The implementation adds only the centered functional sign-in card; no panel or shadow is baked into the background beneath it.

## Required fidelity surfaces

- Fonts and typography: the live card preserves the compact Orby hierarchy and source-aligned weights.
- Spacing and layout rhythm: one centered 390-pixel card with consistent field and button spacing.
- Colors and visual tokens: near-black card and cyan–violet accents remain consistent with the artwork.
- Image quality and asset fidelity: the optimized 1586 × 992 WebP is rendered directly without WebGL or opacity loss.
- Copy and content: Orby brand, workspace label, guidance, field labels, and CTA are unchanged.

Focused-region comparison was unnecessary because the single-card boundary and controls are clearly readable in the full 1440 × 900 comparison.

## Comparison history

1. Previous static implementation: `/tmp/orby-static-art-pass.png`
   - P1: the generated background contained a baked sign-in card under the live form, creating a double-box effect when their edges did not align exactly.
   - Fix: edited the source artwork to remove the entire baked card and reconstruct the covered planet, logo, ring, and background.
2. Post-fix evidence: `/tmp/orby-single-box-pass.png` and `/tmp/orby-single-box-comparison.png`
   - Only the functional HTML sign-in card remains. No actionable P0/P1/P2 differences remain.

## Interaction and runtime checks

- Username and password remain native, focusable inputs.
- Sign-in remains a real form submission.
- Go tests and static JavaScript tests pass.
- Browser render completed successfully.

## Follow-up polish

- None required for the requested single-box correction.

final result: passed
