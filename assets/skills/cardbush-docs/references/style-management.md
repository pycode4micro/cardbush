# CardBush Style Management

Use this skill to keep visual changes coherent across the main app, settings, inspector tabs, Shadow and Assistant windows, and native Electron surfaces.

## Desktop preferences

For a user's desktop preferences, delegate from the local Assistant or a desktop conversation with subagents enabled to the [built-in CardBush Agent](assistant.md#内置-cardbush-agent). Example:

```json
{"agent_id":"builtin.cardbush","prompt":"Set the sidebar tint opacity to 30%, keeping my material, colors and fonts."}
```

The built-in Agent uses `mcp__cardbush_management__read_appearance` with `{}` to check the current settings and `mcp__cardbush_management__update_appearance` with a narrow patch such as `{"sidebarOpacity":30}`. Writes follow normal tool approval. Use the returned state to confirm the change. If the main desktop window or tools are unavailable, report that limitation. Do not edit local storage, app source or build output to change preferences.

- `material` accepts `auto` (Mica Alt), `mica`, `acrylic` or `solid`. The host reports `effectiveMaterial` separately. A result of `none` means a solid backing. System restrictions can override the saved choice.
- `translucentSidebar` controls the sidebar and its flyouts. `sidebarOpacity` controls the opacity of the color over the material. `wallpaperStrength` controls the additional wallpaper tint. Both take 0–100 or `null` for per-mode defaults. `effectiveSidebar: null` means those effects are inactive. The saved values survive switching to solid.
- `themePreference` accepts `system`, `dark`, or `light`. `separateModes` enables independent profiles. A `profile` patch applies to the active profile **after** any mode change. Use `{"profile":{"background":"#203044"}}` to change the base color or `{"profile":{"background":null}}` to clear just that override. Accent and foreground follow the same convention. A read returns an empty string for an inherited color. See `effectiveColors` for the active background, reading surface, foreground and accent. A stored override may be inactive in the other mode. If an inherited color would make text unreadable, the renderer uses that mode's default background and text without changing the saved profile. Check the effective colors before offering a reset. Use separate profiles for independent light and dark colors.
- Font families and styles are profile settings. Interface and code sizes, contrast, motion, pointer cursor and diff indicators are global. Use the tool schema for allowed values. Theme and font imports remain in Settings → Appearance. Only already imported resources can be selected, and a theme must match the active mode.
- Omit all other fields. A request to restore the default material needs only `{"material":"auto"}`. Changing colors does not turn off the material. Confirm the actual mode, especially when following the system.

## Theme development in the repository

Read [theme-contract.md](theme-contract.md) before adding a theme or changing global visual behavior. Treat `src/styles/theme.css` as the base theme token source and `src/features/appearance/themeRuntime.ts` as the renderer-side runtime catalog.

## Workflow

1. Inspect the current UI, the affected component markup, and the existing theme selectors before editing.
2. Define or adjust semantic tokens first. Prefer tokens over repeating literal colors across components.
3. Scope every theme-specific override under `.theme-<theme-id>`; never make a new optional theme silently alter other themes.
4. For a new theme, register every extension point listed in the theme contract. A CSS-only change is incomplete because startup and secondary windows can otherwise flash or fall back.
5. Preserve interaction geometry, focus states, text contrast, imported palette overrides, reduced-motion behavior, and existing responsive layouts.
6. Favor static gradients, borders, masks, and short state transitions. Do not add continuous decorative animations, large-area live blur, remote assets, or layout-triggering effects without measured evidence.
7. For a component change, verify the affected component and its shared states in the relevant themes. For a new theme or global token/runtime change, also verify the main chat, settings, composer, menus, right inspector, review view, Shadow, Assistant, startup splash, and imported-palette mode.
8. Run checks appropriate to the changed surface. Use the full verification below for a new theme or global behavior change; a local style edit needs the affected visual/interaction checks, without unrelated theme setup work.

## Quality Bar

- The theme must feel intentional at first glance but keep long conversations readable.
- Accent colors must communicate hierarchy; they must not color every surface equally.
- Shape language must be consistent across navigation, cards, tabs, popovers, and inputs.
- No copied third-party logo, font, image, or proprietary UI asset may enter the repository without explicit authorization.
- A theme is not complete if a child window, native background, or first paint still uses another theme.

## Verification

For a new theme or global visual change, run:

```powershell
npm run test:appearance
npm run test:panel-motion
npm run typecheck
npm run build
```

When changing appearance behavior, extend the settings interaction checks to cover live updates and persistence in both light and dark modes.
