import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ActivityRail, PluginViewport, ShellFrame, resolveShellMode, shellThemeOverrideCss } from "./index";
import { SettingsGroup, SettingsLayout, SettingsRow } from "../settings";
import { Switch } from "../primitives/foundation";

describe("portable UI foundation", () => {
  it("publishes stable slots and a safe immersive exit", () => {
    const rail = <ActivityRail label="Navigation" />;
    const markup = renderToStaticMarkup(<ShellFrame theme="dark" rail={rail} activePlugin="example" mode="immersive"
      escape={{ label: "Return to Hub", onClick() {} }}><PluginViewport id="example">View</PluginViewport></ShellFrame>);
    expect(markup).toContain('data-shell-mode="immersive"');
    expect(markup).toContain('data-duya-slot="rail"');
    expect(markup).toContain('data-duya-slot="viewport" data-duya-plugin="example"');
    expect(markup).toContain("Return to Hub");
    expect(renderToStaticMarkup(<ShellFrame theme="dark" rail={rail} mode="immersive">View</ShellFrame>)).toContain('data-shell-mode="default"');
    expect(resolveShellMode("immersive", true)).toBe("default");
  });

  it("keeps settings out of immersive mode and renders an accessible row", () => {
    const settings = <SettingsLayout title="Preferences"><SettingsGroup>
      <SettingsRow title="Demo" control={<Switch aria-label="Demo" defaultChecked />} />
    </SettingsGroup></SettingsLayout>;
    const markup = renderToStaticMarkup(<ShellFrame theme="light" rail={<ActivityRail label="Navigation" />}
      mode="immersive" settings activePlugin="example">{settings}</ShellFrame>);
    expect(markup).toContain('data-duya-slot="settings"');
    expect(markup).toContain('data-shell-mode="default"');
    expect(markup).not.toContain('data-active-plugin');
    expect(markup).toContain('role="switch"');
  });

  it("permits only known hex color tokens in the override layer", () => {
    const tokens = { "bg-canvas": "#203040", accent: "#123; } body{display:none}", extra: "#fff" };
    expect(shellThemeOverrideCss(tokens)).toBe("@layer duya.override { [data-duya-shell] { --duya-bg-canvas:#203040; } }");
    expect(shellThemeOverrideCss({ "bg-canvas": "url(https://example.com)" })).toBe("");
  });
});
