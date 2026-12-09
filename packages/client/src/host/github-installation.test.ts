import { expect, test, vi } from "vitest";
import { verifyGitHubInstallation } from "./github-installation.js";

const install = { id: 57, app_slug: "lab", suspended_at: null, repository_selection: "selected",
  permissions: { issues: "write", pull_requests: "read" } };
const token = "fixture-user-token";
const target = { repository: "org/allowed", tool: "issue_write" as const };

function fixture(installation = install, repositories = [{ full_name: "Org/Allowed" }]) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://api.github.com");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
    expect(init?.redirect).toBe("error");
    if (url.pathname === "/user/installations" && url.searchParams.get("page") === "1") {
      return Response.json({ installations: [] }, { headers: { Link: '<https://untrusted.example/>; rel="next"' } });
    }
    if (url.pathname === "/user/installations") return Response.json({ installations: [installation] });
    expect(url.pathname).toBe("/user/installations/57/repositories");
    return Response.json({ repositories });
  });
}

test("binds to the correct GitHub App and current authorized repository (without following Link targets)", async () => {
  const fetcher = fixture();
  await verifyGitHubInstallation(fetcher, token, "lab", 57, undefined, target);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(verifyGitHubInstallation(fetcher, token, "other-app", 57, undefined, target)).rejects.toThrow("selected");
  await expect(verifyGitHubInstallation(fetcher, token, "lab", 58, undefined, target)).rejects.toThrow("selected");
});

test("rejects unselected, revoked, suspended and insufficient grants", async () => {
  await expect(verifyGitHubInstallation(fixture(install, []), token, "lab", 57, undefined, target))
    .rejects.toThrow("not granted access");
  await expect(verifyGitHubInstallation(fixture({ ...install, repository_selection: "all" }), token, "lab", 57))
    .rejects.toThrow("selected");
  await expect(verifyGitHubInstallation(fixture({ ...install, suspended_at: "2026-12-09" } as unknown as typeof install), token, "lab", 57))
    .rejects.toThrow("selected");
  await expect(verifyGitHubInstallation(fixture(), token, "lab", 57, undefined, { ...target, tool: "create_pull_request" }))
    .rejects.toThrow("required write permission");
});

test("finds a unique Issue-only installation using the signed-in GitHub user", async () => {
  await expect(verifyGitHubInstallation(fixture(), token, "lab", undefined, undefined, undefined, true)).resolves.toBe(57);
  const broad = { ...install, permissions: { ...install.permissions, workflows: "write" } };
  await expect(verifyGitHubInstallation(fixture(broad), token, "lab", undefined, undefined, undefined, true))
    .rejects.toThrow("no other write permissions");
  await expect(verifyGitHubInstallation(fixture(broad), token, "lab", 57, undefined, target, true))
    .rejects.toThrow("no other write permissions");
});

test("does not guess between multiple eligible GitHub installations", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ installations: [install, { ...install, id: 58 }] }));
  await expect(verifyGitHubInstallation(fetcher, token, "lab", undefined, undefined, undefined, true))
    .rejects.toThrow("Multiple eligible");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test.each(["admin", "unexpected", "write"])("denies a non-Issue %s grant even for a previously bound account", async grant => {
  const expanded = { ...install, permissions: { ...install.permissions, contents: grant } };
  await expect(verifyGitHubInstallation(fixture(expanded), token, "lab", 57, undefined, target, true))
    .rejects.toThrow("no other write permissions");
});
