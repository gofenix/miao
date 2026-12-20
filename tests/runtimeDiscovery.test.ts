import { expect, it, vi } from "vitest";
import { RuntimeDiscovery } from "../src/runtime/runtimeDiscovery";
it("uses PATH first, supplies the merged Node path, and caches for 15s", async () => {
  let time = 0;
  const version = vi.fn(async () => "1.9.0");
  const discovery = new RuntimeDiscovery({ platform: "darwin", home: "/home/test", env: { PATH: "/custom:/usr/bin" },
    executable: async file => ["/custom/pi", "/opt/homebrew/bin/pi"].includes(file), version,
    directories: async () => [], now: () => time });
  const found = await discovery.detect();
  expect(found.binary).toBe("/custom/pi");
  expect(found.env.PATH).toContain("/opt/homebrew/bin");
  expect(found.version).toBe("1.9.0");
  time = 14_999;
  expect(await discovery.detect()).toBe(found);
  expect(version).toHaveBeenCalledTimes(1);
  await discovery.detect("", true);
  expect(version).toHaveBeenCalledTimes(2);
  time += 15_000;
  await discovery.detect();
  expect(version).toHaveBeenCalledTimes(3);
});
it("discovers nvm and fnm versions when GUI PATH omits them", async () => {
  const visits: string[] = [];
  const discovery = new RuntimeDiscovery({ platform: "linux", home: "/home/test", env: { FNM_DIR: "/fnm" },
    directories: async root => root === "/fnm/node-versions" ? ["v9.0.0", "v24.0.0"] : root.includes(".nvm") ? ["v22.0.0"] : [],
    executable: async file => { visits.push(file); return file.includes("/fnm/node-versions/"); }, version: async () => "1.9.0" });
  expect((await discovery.detect()).binary).toBe("/fnm/node-versions/v24.0.0/installation/bin/pi");
  expect(visits).toContain("/home/test/.nvm/versions/node/v22.0.0/bin/pi");
});
it("supports absolute override, Windows PATH casing and roaming npm", async () => {
  const paths = ["C:\\Users\\You\\AppData\\Roaming\\npm\\pi.cmd", "C:\\Portable\\pi.exe"];
  const discovery = new RuntimeDiscovery({ platform: "win32", home: "C:\\Users\\You", env: { Path: "C:\\Windows", APPDATA: "C:\\Users\\You\\AppData\\Roaming" },
    directories: async () => [], executable: async file => paths.includes(file), version: async () => "1.9.0" });
  expect((await discovery.detect()).binary).toBe(paths[0]);
  expect((await discovery.detect(paths[1])).env.Path).toMatch(/^C:\\Portable;/);
  await expect(discovery.detect("pi.cmd")).rejects.toThrow("绝对路径");
});
it("skips broken auto candidates but reports failed explicit override", async () => {
  const discovery = new RuntimeDiscovery({ platform: "linux", env: { PATH: "/broken" }, directories: async () => [],
    executable: async file => file === "/broken/pi" || file === "/usr/bin/pi",
    version: async file => { if (file.startsWith("/broken")) throw new Error("broken shim"); return "1"; } });
  expect((await discovery.detect()).binary).toBe("/usr/bin/pi");
  await expect(discovery.detect("/broken/pi")).rejects.toThrow("broken shim");
});
it("discovers agy under ~/.local/bin without a shell and supports a custom path", async () => {
  const paths = ["/home/test/.local/bin/agy", "/custom/agy"];
  const discovery = new RuntimeDiscovery({ command: "agy", platform: "darwin", home: "/home/test", env: { PATH: "/usr/bin" },
    directories: async () => [], executable: async file => paths.includes(file), version: async () => "1.6.1" });
  expect((await discovery.detect()).binary).toBe(paths[0]);
  expect((await discovery.detect(paths[1])).binary).toBe(paths[1]);
});

it("finds OpenCode on Homebrew and in its own install directory without Pi", async () => {
  const paths = ["/opt/homebrew/bin/opencode", "/home/test/.opencode/bin/opencode"];
  const discovery = new RuntimeDiscovery({ command: "opencode", platform: "darwin", home: "/home/test", env: { PATH: "/usr/bin" },
    directories: async () => [], executable: async file => paths.includes(file), version: async () => "opencode v2.5.1" });
  expect(await discovery.detect()).toMatchObject({ binary: paths[0], version: "opencode v2.5.1" });
  paths.shift();
  expect((await discovery.detect("", true)).binary).toBe(paths[0]);
});
